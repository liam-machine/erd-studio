/**
 * Import DBML — turn a DBML file (ERD Studio's own rich export, or one from
 * dbdiagram.io or any other tool) into a NEW logical subject area: the table
 * files the library does not have yet, the subject area document, its
 * relationships and, from the file's own `erd_layout` when it has one, the
 * canvas positions and sticky notes. The reading half is
 * `src/services/dbmlImportParse.ts`; the command writes what this plans the
 * way Import from dbt writes a draft (`saveTable`, the subject area file created
 * with `wx`, rollback on failure).
 *
 * The mapping is the rich export's (`toDbmlRich` in `@erd-studio/core`) in
 * reverse, its property names read from core's `dbmlRichProperties` with or
 * without the `erd_` prefix:
 *
 * | DBML | ERD Studio |
 * |---|---|
 * | `Project name { Note }` | suggested subject area name; its description |
 * | `TableGroup` or schema named after a layer | suggested layer (other groups are reported, not kept) |
 * | `Table [schema.]name`, its `Note` | table name and schema, description |
 * | `role`, `grain`, `alias` | `modelRole` (from another tool, only a role ERD Studio knows), `grain`, `alias` |
 * | `schema` on a table with none | `schema` (how the export writes `public`, which DBML reads as no schema) |
 * | `rationale_<snake_case>` | `rationale.<camelCase>` |
 * | `meta_<key>`, `meta_json` | `meta`, exactly |
 * | `pk`, `indexes { (a, b) [pk] }` | `isPrimaryKey` |
 * | `natural_key`, `scd_type`, `additive_type`, `foreign_key` | the column flags |
 * | column `note` | column description |
 * | `Ref`, and `[ref: …]` on a column | a relationship stored from its FK (many) side — of a one-to-one, the column that declared it, else the second end as DBML reads it; a composite one is one entry per column pair sharing `compositeKey`, imported whole or not at all; the ref's name is its role; `?` (optional) is not kept |
 * | `Note name [color]` and its layout | an annotation; `linked_table` links it to a table (in ERD Studio's own export, even one not in the diagram, as the diagram had it) |
 * | the Project's `erd_layout` | table positions (by name: the DBML name, then the imported one, then ignoring case) and sticky-note boxes (by Note name) |
 * | the placeholder column (`erd_placeholder`) | dropped: the table has no columns |
 * | `records` in a Table, or a top-level `Records` | a new table's sample rows (D37): a nested `records (…)` block in its file, at most `SAMPLE_ROWS_LIMIT` rows, columns renamed with the table's, an enum reference as text (core's `sampleCellAsText`); a DBML project only |
 *
 * What DBML can say and ERD Studio has no field for is kept under the
 * reserved `dbml` key of the table's or column's `meta` (see
 * {@link DBML_META_KEY}), so nothing a team wrote is lost and a later rich
 * export carries it back out (inside `meta_json`):
 *
 * - column: `not_null`, `unique` (not the `unique` an exported one-to-one
 *   adds to its FK column), `increment`, `default` (an expression in
 *   backticks), `checks`, `enum` (an enum type's values; `{ name, note }`
 *   for one with a note), `name` (the original name, when it had to
 *   change), `properties` (custom properties that are not ERD Studio's);
 * - table: `indexes` (every index but the primary key), `primary_key` (the
 *   primary key index's own `name`, `type` and `note`, when it has any:
 *   `(a, b) [pk, name: 'x_pkey']`), `checks`, `header_color`, `alias` (the
 *   DBML alias, `Table users as U`), `name` (the original name, when it had
 *   to change and cannot be the warehouse `alias`), `properties`.
 *
 * Dropped, and listed in the report: sample rows (Records) of a table the
 * library already has or of a project that stores YAML (and rows past the
 * limit or that would start with a sign, counted), a ref's
 * `delete` / `update` / `color` / `inactive`, the project's `database_type`
 * and other settings, table groups other than the layer's, an enum no new
 * column has, dependency arrows, diagram views, and a sticky note's own
 * properties. A property set both plain and with the `erd_` prefix is read
 * from the prefixed one; the plain one is the team's own, kept in
 * `meta.dbml.properties`.
 *
 * Names: a table name must match `TABLE_NAME_PATTERN` and a column name
 * `COLUMN_NAME_PATTERN`; one that does not becomes the nearest name that does
 * (`Order Items` → `Order_Items`), with the original kept as the warehouse
 * `alias` when it can be one, else in `meta.dbml.name`. Two tables whose
 * names differ only by schema or case become `{schema}_{name}` with
 * `alias: {name}`, except for a DBML diagram (`schemaScopedNames`), where a
 * table is its schema folder and name: two tables of one name in different
 * schemas keep their names, each in its own schema folder, and the plan
 * names them `<schema>.<name>` ({@link PlannedName.ref}). A name the Table Library already has, in any case, is used
 * as it is in the library (never overwritten, in the library's spelling)
 * only when the library's table has the same columns, by name; otherwise the
 * file's table is imported as its own, `{diagram}_{name}` with
 * `alias: {name}`, so the diagram shows what the file says (#269). The
 * `sameName: 'reuse'` input keeps the library's table whatever its columns.
 *
 * Pure: no `vscode`, no file access. The library comes in as two lookups.
 */

import {
  DBML_DIAGRAM_PROPERTIES,
  DBML_RICH_COLUMN_PROPERTIES,
  DBML_RICH_META_JSON_PROPERTY,
  DBML_RICH_META_PREFIX,
  DBML_RICH_NOTE_PROPERTIES,
  DBML_RICH_PLACEHOLDER_PROPERTY,
  DBML_RICH_PROPERTY_PREFIX,
  DBML_RICH_TABLE_PROPERTIES,
  MAX_COMPOSITE_PAIRS,
  bareDbmlProperty,
  isValidTableAlias,
  linkKey,
  normaliseRelationshipRole,
  rationaleKeyOf,
  readMeta,
  sameLink,
  sampleCellAsText,
  sampleRowsWriteOrder,
  setMetaEntry,
  stickyColourOfHex,
} from '@erd-studio/core';
import type {
  Annotation,
  ColumnDef,
  Meta,
  MetaValue,
  NodePosition,
  Rationale,
  Relationship,
  SemanticTable,
  TableRelationship,
  TableRole,
  ViewConfig,
} from '../types/semantic';
import { COLUMN_NAME_PATTERN, TABLE_NAME_PATTERN } from '../types/naming';
import { normaliseName } from './nameUtils';
import { isValidTableRole } from '../providers/payloadValidation';
import { buildDraftSubjectAreaDocument, foldToAscii, freeSubjectAreaSlug, serializeDraftSubjectAreaDocument, toSubjectAreaSlug } from './dbtDraft';
import { libraryRelationshipsOf, nextCompositeKey, routeToLibrary } from './libraryRelationships';
import type { SampleCell, SampleData } from '@erd-studio/core';
import type { DbmlEnum, DbmlEnumValue, DbmlField, DbmlModel, DbmlProperties, DbmlRecords, DbmlRefEnd, DbmlTable } from './dbmlImportParse';
import { ledgerHasLosses, ledgerLeftOut, ledgerNotes, savedOptionalNote, type LedgerEntry } from './importLedger';

/** The `meta` key that holds what DBML says and ERD Studio has no field for. */
export const DBML_META_KEY = 'dbml';

/** A subject area name the suggestion falls back to. */
export const DBML_IMPORT_DEFAULT_NAME = 'dbml-import';


// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/**
 * Table positions and sticky-note boxes from the file's own `erd_layout`
 * (its Project's last key, as ERD Studio's rich export and its stored
 * diagrams write it): what `readErdLayoutDbml` in `@erd-studio/core/dbml`
 * reads, structurally the same. Positions are keyed by table name, with no
 * schema; a sticky note's `id` is its Note's name.
 */
export interface DbmlImportLayout {
  positions: Readonly<Record<string, { x: number; y: number }>>;
  stickies: ReadonlyArray<{ id: string; x: number; y: number; width?: number; height?: number }>;
  /** Sentences for what in `erd_layout` could not be read. */
  problems?: readonly string[];
}

/** What the planner needs from the Table Library (`TableLibraryService`). */
export interface DbmlImportLibrary {
  /** The library's spelling of `name`, ignoring case, or null (`findTableNameIgnoringCase`). */
  findTableName(name: string): string | null;
  /** The library table (`getTable`), or null when its file cannot be read. The planner copies it before changing it. */
  getTable(name: string): SemanticTable | null;
  /**
   * The layer a library table's file is in (a DBML table's `<layer>/tables/`
   * folder), for the report's words; undefined for a table with no layer of
   * its own (a YAML library). Absent: no layer is named.
   */
  layerOf?(name: string): { id: string; label: string } | undefined;
  /**
   * The library tables an earlier import kept as their own copy of a table
   * called `name` (#269): those whose `alias` is `name`, or whose original
   * name (`meta.dbml.name`, kept when the table had an alias of its own) is,
   * ignoring case. Reused when the columns match, instead of another copy.
   * Absent: none is looked for.
   */
  earlierCopiesOf?(name: string): string[];
  /**
   * For a DBML diagram (`schemaScopedNames`): the library's tables called
   * `name` (without case), each with its schema folder (`''` for a YAML
   * table) and its library reference (`<schema>.<name>` where two schema
   * folders share the name), which `getTable`, `layerOf` and the write
   * planner answer to. Absent: a name is one table.
   */
  tablesNamed?(name: string): ReadonlyArray<{ schema: string; name: string; ref: string }>;
}

/**
 * What an import does with a table whose name the Table Library already has
 * (#269). `auto` (the default): reuse the library's table when it has the
 * same columns, by name, as the file's (or an earlier import's copy that
 * does), else import the file's table as its own, `{diagram}_{name}`.
 * `reuse`: the library's table, whatever its columns (the file's other
 * columns are not added, and references that need them are left out).
 */
export type DbmlImportSameName = 'auto' | 'reuse';

export interface PlanDbmlImportInput {
  model: DbmlModel;
  /** The file's `erd_layout`, when it has one. */
  layout?: DbmlImportLayout;
  /** The layer id the subject area goes in. */
  layer: string;
  /** The new subject area's name (its file name, already validated). */
  subjectAreaName: string;
  /** The DBML file's name, for the default description. */
  fileName?: string;
  /** Overrides the description (default: the Project note; else "Imported from <file>." for a file ERD Studio did not write). */
  description?: string;
  library: DbmlImportLibrary;
  /**
   * Relationships go to their FK tables' library files (true), or into the
   * new subject area's `logical.relationships` (false). The command decides
   * with `usesLibraryRelationships`, as Import from dbt does.
   */
  libraryRelationships: boolean;
  /** `drawnDiagramCopies(...)` of the project's other diagrams: a link one keeps a copy of stays in this file (see `routeToLibrary`). */
  diagramCopies?: readonly Relationship[];
  /**
   * The new diagram can hold no relationships (a `.dbml` diagram, D5): a
   * relationship the library cannot take (its foreign-key table's file could
   * not be read) is left out and named in `report.dropped`, never kept in
   * the document or counted. Needs `libraryRelationships`.
   */
  diagramHoldsNoRelationships?: boolean;
  /** A table whose name the Table Library already has (default `auto`, see {@link DbmlImportSameName}). */
  sameName?: DbmlImportSameName;
  /**
   * The project stores tables as DBML, whose table files keep sample rows
   * (D37): the rows of each table the import creates are kept
   * ({@link DbmlImportPlan.sampleData}). Absent or false (a project that
   * stores YAML): every `Records` block is reported as not imported.
   */
  sampleRows?: boolean;
  /**
   * The new diagram is a DBML diagram, whose tables are their schema folders
   * and names: two tables of one name in different schemas (the file's, or
   * one the library has) are each themselves, never renamed `{schema}_{name}`,
   * and a table is a library table (#269) only when the library has it in
   * the same schema folder. A table with no schema goes to the layer's own
   * schema folder.
   */
  schemaScopedNames?: boolean;
}

// ---------------------------------------------------------------------------
// Outputs
// ---------------------------------------------------------------------------

/** The subject area document, in the key order `createDomain` writes (v5 keys; see {@link serializeDbmlImportDocument}). */
export interface DbmlImportSubjectAreaDocument {
  schemaVersion: number;
  domain: string;
  layer: string;
  description: string;
  logical: { models: string[]; relationships: Relationship[] };
  viewConfig: ViewConfig;
}

/** A name the import changed. */
export interface DbmlImportRename {
  kind: 'table' | 'column';
  /** The table's imported name (for a column, the table it is in). */
  table: string;
  /** As the DBML file writes it (a table schema-qualified when it has a schema). */
  from: string;
  to: string;
  /**
   * `invalid-name`: not a name ERD Studio can use; `same-name`: another table
   * in the file has the same name in another schema or case; `duplicate`: two
   * columns became one name; `in-library`: the Table Library has a table of
   * that name with other columns (#269), named in {@link inLibrary}.
   */
  reason: 'invalid-name' | 'same-name' | 'duplicate' | 'in-library';
  /** With `in-library`: the library's table of that name, and its layer when it has one. */
  inLibrary?: { name: string; layer?: { id: string; label: string } };
}

/** A table the library already has: used as it is, never overwritten. */
export interface DbmlImportReused {
  /** The library's spelling. */
  name: string;
  /** As the DBML file writes it. */
  dbmlName: string;
  /** DBML columns the library's table does not have (they are not added). */
  missingColumns: string[];
  /** The library table's columns the DBML table does not have (the diagram shows them too); absent when none or unreadable. */
  extraColumns?: string[];
  /** The layer its file is in, when it has one (a DBML table). */
  layer?: { id: string; label: string };
}

/** What kind of thing an import leaves out: the summary gives each kind one line. */
export type DbmlImportDroppedKind =
  | 'table-group'
  | 'database-type'
  | 'project-setting'
  | 'records'
  | 'enum'
  | 'dependencies'
  | 'diagram-views'
  | 'reference'
  | 'reference-settings'
  | 'sticky-note';

/** Something in the file the import does not keep, and why. */
export interface DbmlImportDropped {
  kind: DbmlImportDroppedKind;
  /** The whole description (`Table group people (2 tables)`). */
  what: string;
  why: string;
  /** Its short name, for a summary line that lists several of a kind (`people`; a reference's settings). */
  item: string;
}

export interface DbmlImportReport {
  /** Tables created, in file order. */
  newTables: string[];
  reusedTables: DbmlImportReused[];
  renamed: DbmlImportRename[];
  dropped: DbmlImportDropped[];
  /** Kept, but worth saying (a value ERD Studio does not recognise, kept in `meta.dbml`). */
  notes: string[];
  /** Tables and columns that keep DBML-only settings in `meta.dbml`. */
  keptInMeta: number;
  /**
   * Relationships, as the canvas counts them: a composite reference (one
   * entry per column pair sharing a `compositeKey`) is one, so the dry run
   * and the canvas footer agree (onboarding story 06).
   */
  relationships: number;
  /** Relationships stored in table files (library mode), the rest in the subject area file. Composites once. */
  relationshipsInLibrary: number;
  /** Links the Table Library already stores: left as the library has them. Composites once. */
  relationshipsAlreadyInLibrary: number;
  /** Refs that were optional (`?`): a YAML relationship does not record optionality. */
  optionalRefs: number;
  /**
   * Refs that were required in the source: every foreign-key (many side)
   * column NOT NULL (`not null`, or part of its table's primary key). Not the
   * refs without a `?`: a `?` is often left off a nullable key, and written
   * on a NOT NULL one. A DBML project saves every relationship as optional
   * (`>?`, D18); the note counts these ({@link savedOptionalNote}).
   */
  requiredRefs: number;
  /** Refs imported (each composite once): what {@link requiredRefs} is counted of. */
  countedRefs: number;
  /** The file is ERD Studio's own rich export (whose `?`s are its own, so not worth a word). */
  erdStudioExport: boolean;
  /** Tables placed from the layout; the rest are placed by the canvas when it opens. */
  positioned: number;
  unpositioned: number;
  stickyNotes: number;
  /** Whether the file had an `erd_layout`, and what in it could not be read. */
  layoutRead: boolean;
  layoutProblems: string[];
  /**
   * What the import itself changed or could not keep (`importLedger.ts`):
   * rendered with the conversion's own ledger into the notes and the Not
   * imported list ({@link importPlanNotes}, {@link importLeftOut}). [] when
   * everything came across as written.
   */
  ledger: LedgerEntry[];
}

export interface DbmlImportPlan {
  subjectAreaName: string;
  layer: string;
  /** Every table in the subject area, in file order: what `logical.models` holds. */
  modelNames: string[];
  /** Table files to create (`saveTable`), library relationships already on them in library mode. */
  newTables: SemanticTable[];
  /** Names (the library's spelling) the library already has: referenced only. */
  reusedTables: string[];
  /** Every relationship, stored from its FK side. */
  relationships: Relationship[];
  /** Existing library tables that gain relationships (library mode): save each after the subject area is written. */
  changedLibraryTables: SemanticTable[];
  /**
   * The library reference each of {@link changedLibraryTables} was read by,
   * where it differs from its name (`<schema>.<name>`: another schema folder
   * has the name): what to save it as (its own file, never its namesake's).
   */
  changedLibraryRefs?: ReadonlyMap<SemanticTable, string>;
  /** The subject area file's content. */
  document: DbmlImportSubjectAreaDocument;
  report: DbmlImportReport;
  /**
   * The sample rows (D37) each of {@link newTables} gets in its file, by the
   * table itself (a plan's name can differ from its file's): its columns
   * renamed as the table's are, at most `SAMPLE_ROWS_LIMIT` rows, an enum
   * reference as text, rows that would start with a sign left out. Only
   * with `sampleRows`; absent when no table has any. Values may be real
   * data: they go to the table files and the draft's diagram, never into a
   * report line, note, log or telemetry.
   */
  sampleData?: ReadonlyMap<SemanticTable, SampleData>;
}

// ---------------------------------------------------------------------------
// Analysis: the defaults for the command's prompts
// ---------------------------------------------------------------------------

export interface DbmlImportAnalysis {
  /** A free subject area slug: the Project name, else the file name. */
  suggestedName: string;
  /** A configured layer a TableGroup or schema is named after, when one is. */
  suggestedLayer?: string;
  projectName: string | null;
  tableCount: number;
  relationshipCount: number;
  stickyNoteCount: number;
  erdStudioExport: boolean;
}

export interface AnalyseDbmlOptions {
  layerIds: readonly string[];
  fileName?: string;
  /** Subject area names already used (in the suggested layer); the suggestion avoids them. */
  takenSubjectAreaNames?: Iterable<string>;
}

/** Defaults for the import's prompts. */
export function analyseDbml(model: DbmlModel, options: AnalyseDbmlOptions): DbmlImportAnalysis {
  const analysis: DbmlImportAnalysis = {
    suggestedName: suggestDbmlSubjectAreaName(model, options.fileName, options.takenSubjectAreaNames),
    projectName: model.project?.name ?? null,
    tableCount: model.tables.length,
    relationshipCount: model.refs.length,
    stickyNoteCount: model.notes.length,
    erdStudioExport: model.erdStudioExport,
  };
  const layer = suggestDbmlLayer(model, options.layerIds);
  if (layer) analysis.suggestedLayer = layer;
  return analysis;
}

/**
 * The layer a file suggests: the TableGroup named after a configured layer
 * that holds the most tables (ERD Studio's export writes one, named after the
 * layer), else the configured layer most tables' schema is named after.
 * Matched without case; returned as `layerIds` spells it.
 */
export function suggestDbmlLayer(model: DbmlModel, layerIds: readonly string[]): string | undefined {
  const layerOf = (name: string | null | undefined): string | undefined =>
    name ? layerIds.find((id) => id.toLowerCase() === name.toLowerCase()) : undefined;
  let best: { layer: string; count: number } | undefined;
  for (const group of model.tableGroups) {
    const layer = layerOf(group.name);
    if (layer && (!best || group.tables.length > best.count)) best = { layer, count: group.tables.length };
  }
  if (best) return best.layer;
  const counts = new Map<string, number>();
  for (const table of model.tables) {
    const layer = layerOf(table.schema);
    if (layer) counts.set(layer, (counts.get(layer) ?? 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/**
 * A subject area slug for the file: its Project name, else its file name
 * (without folders or `.dbml`), else `dbml-import`; with `taken`, a `-2`,
 * `-3`… suffix keeps it free.
 */
export function suggestDbmlSubjectAreaName(model: DbmlModel, fileName?: string, taken: Iterable<string> = []): string {
  const base = toSubjectAreaSlug(nameWords(model.project?.name ?? ''))
    || toSubjectAreaSlug(nameWords(baseNameOf(fileName ?? '')))
    || DBML_IMPORT_DEFAULT_NAME;
  return freeSubjectAreaSlug(base, taken);
}

/**
 * A name as words for a slug: camel case split ({@link splitWords}), every
 * separator (`_`, `-`, `.`, spaces) one word break, and accents dropped
 * (`Café` → `Cafe`), so `SM_SalesSense` reads `sm-sales-sense`, never
 * `sm_sales-sense`.
 */
function nameWords(name: string): string {
  return splitWords(foldToAscii(name))
    .replace(/[\s_.\-]+/g, ' ')
    .trim();
}

/**
 * Mixed-case product names read as one word (`PostgreSQL` → `postgresql`,
 * not `postgre-sql`). The general rule cannot tell `PostgreSQL` from
 * `CustomerID`, so the ones a schema's name commonly carries are listed.
 */
const ONE_WORD_NAMES = [
  'PostgreSQL', 'MySQL', 'NoSQL', 'GraphQL', 'SQLite', 'MongoDB', 'DynamoDB', 'CosmosDB', 'DuckDB', 'CockroachDB',
  'MariaDB', 'ClickHouse', 'BigQuery', 'PowerBI', 'GitHub', 'GitLab', 'DevOps', 'OAuth',
  'JavaScript', 'TypeScript', 'OpenAPI',
];
const ONE_WORD_PATTERN = new RegExp(`(${ONE_WORD_NAMES.join('|')})(?![a-z])`, 'g');

/**
 * The words of a name written in camel case, for a readable file name:
 * `AdventureSales` → `Adventure Sales` (`adventure-sales`, not
 * `adventuresales`), `DBMLProject` → `DBML Project`, `CustomerID` →
 * `Customer ID`. A run of capitals stays one word (`OMOP`, `SQLServer` →
 * `SQL Server`), a plural acronym too (`IDs`, `URLs`), and so does a known
 * mixed-case name (`PostgreSQL`, `MySQL`: {@link ONE_WORD_NAMES}).
 */
export function splitWords(name: string): string {
  const kept: string[] = [];
  // \u0000 and \u0001 mark the kept words below: a name's own control characters are spaces.
  const masked = name.replace(/[\u0000-\u001f]/g, ' ').replace(ONE_WORD_PATTERN, (word) => {
    kept.push(word);
    return `\u0000${kept.length - 1}\u0001`;
  });
  return masked
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z](?!s(?![a-z]))[a-z])/g, '$1 $2')
    .replace(/([a-z0-9])\u0000/g, '$1 \u0000')
    .replace(/\u0001([A-Za-z0-9])/g, '\u0001 $1')
    .replace(/\u0000(\d+)\u0001/g, (_, i: string) => kept[Number(i)]);
}

/** `a/b/silver.dbml` → `silver`. */
function baseNameOf(fileName: string): string {
  const last = fileName.split(/[\\/]/).pop() ?? '';
  return last.replace(/\.dbml$/i, '');
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** The nearest `TABLE_NAME_PATTERN` name: other characters become `_`, none at either end. */
export function sanitiseDbmlTableName(name: string): string {
  if (TABLE_NAME_PATTERN.test(name)) return name;
  return name.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'table';
}

/** The nearest `COLUMN_NAME_PATTERN` name: other characters become `_`. */
export function sanitiseDbmlColumnName(name: string): string {
  if (COLUMN_NAME_PATTERN.test(name)) return name;
  const out = name.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return out || 'column';
}

/** A real number (not NaN or ±Infinity). */
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/**
 * `name`, or `name_2`, `name_3`… — the first not in `used` (normalised) and
 * not `taken`; adds it to `used`.
 */
function freeName(name: string, used: Set<string>, taken: (candidate: string) => boolean = () => false): string {
  let candidate = name;
  for (let n = 2; used.has(normaliseName(candidate)) || taken(candidate); n++) candidate = `${name}_${n}`;
  used.add(normaliseName(candidate));
  return candidate;
}

/** How a DBML table is written: `schema.name`, or `name`. */
function dbmlTableLabel(table: Pick<DbmlTable, 'schema' | 'name'>): string {
  return table.schema ? `${table.schema}.${table.name}` : table.name;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/** One DBML table as it will be imported. */
interface PlannedTable {
  dbml: DbmlTable;
  /**
   * Its name in the plan (the library's spelling when reused): its name, or,
   * where another table of the plan or the library has its name in another
   * schema folder, `<schema>.<name>` (its {@link PlannedName.ref}).
   */
  name: string;
  /** The new table to create; undefined when the library has it. */
  table?: SemanticTable;
  /** The library's copy, when reused and readable. */
  library?: SemanticTable | null;
  reused: boolean;
  /** DBML column name → imported column name. */
  columns: Map<string, string>;
  /** Lowercased imported column names that are the primary key. */
  primaryKey: Set<string>;
  /** A new table named in the plan by its reference: its own name, which its file takes. */
  ownName?: string;
}

interface Context {
  report: DbmlImportReport;
  /** The file is ERD Studio's own export, so its `role` is a role whatever it says. */
  erdStudioExport: boolean;
  /** ERD Studio's plain (v1) export: a one-to-one's first end is the FK. */
  erdStudioPlainExport: boolean;
  /**
   * Keys the source itself declared, read back from an export's `meta_json`
   * (a column's `unique`, a table's unique indexes by their columns): a
   * one-to-one's `unique` that is one of these is the source's, not the
   * export's addition, so it stays (see `dropOneToOneUniques`).
   */
  declaredUnique: WeakSet<object>;
  declaredUniqueIndexes: WeakMap<object, Set<string>>;
}

/**
 * What importing `model` as a new subject area writes, and what it reports.
 * Never touches the library: reused tables are referenced, and in library
 * mode the ones that gain relationships come back as copies to save.
 */
export function planDbmlImport(input: PlanDbmlImportInput): DbmlImportPlan {
  const { model } = input;
  const report: DbmlImportReport = {
    newTables: [],
    reusedTables: [],
    renamed: [],
    dropped: [],
    notes: [],
    keptInMeta: 0,
    relationships: 0,
    relationshipsInLibrary: 0,
    relationshipsAlreadyInLibrary: 0,
    optionalRefs: 0,
    requiredRefs: 0,
    countedRefs: 0,
    erdStudioExport: model.erdStudioExport,
    positioned: 0,
    unpositioned: 0,
    stickyNotes: 0,
    layoutRead: input.layout !== undefined,
    layoutProblems: [...(input.layout?.problems ?? [])],
    ledger: [],
  };
  const ctx: Context = {
    report, erdStudioExport: model.erdStudioExport, erdStudioPlainExport: model.erdStudioPlainExport === true,
    declaredUnique: new WeakSet(), declaredUniqueIndexes: new WeakMap(),
  };

  const names = planTableNames(model.tables, input, ctx);
  const planned: PlannedTable[] = model.tables.map((dbml, i) => planTable(dbml, names[i], input.library, ctx));
  applyEnums(model, planned, ctx);

  let relationships = planRelationships(model, tableLookup(planned), ctx);
  const newTables = planned.filter((p) => p.table).map((p) => p.table!);

  // Relationships: to the library files of their FK tables, or the subject area file.
  let domainRelationships: Relationship[] = relationships;
  const copyRefs = new Map<SemanticTable, string>();
  let changedLibraryTables: SemanticTable[] = [];
  if (input.libraryRelationships && relationships.length > 0) {
    const copies = new Map<string, SemanticTable | null>();
    const libraryCopy = (name: string): SemanticTable | null => {
      const key = normaliseName(name);
      if (!copies.has(key)) {
        const found = planned.find((p) => p.reused && normaliseName(p.name) === key);
        const source = found ? found.library ?? null : input.library.getTable(name);
        const copy = source ? structuredClone(source) : null;
        copies.set(key, copy);
        // Read by a reference that is not its name (another schema folder has it): saved by that reference.
        if (copy && normaliseName(copy.name) !== key) copyRefs.set(copy, name);
      }
      return copies.get(key) ?? null;
    };
    // Asked before routing, which adds to the copies.
    const stored = new Set(relationships.filter((rel) =>
      [rel.fromModel, rel.toModel].some((n) => {
        const m = libraryCopy(n);
        return !!m && libraryRelationshipsOf(m).some((r) => sameLink(r, rel));
      })));
    // A composite goes whole into one file or not at all: core reads a group
    // from one file, and fewer pairs than the reference has are not one. It is
    // left out where the library already stores some of its pairs (which stay
    // as the library has them), and stays here where another diagram keeps a
    // copy of one.
    const held = new Set((input.diagramCopies ?? []).map(linkKey));
    const left = new Set<Relationship>();
    const keptHere = new Set<Relationship>();
    for (const members of compositeGroupsOf(relationships)) {
      const already = members.filter((m) => stored.has(m));
      if (already.length > 0 && already.length < members.length) {
        for (const m of members) left.add(m);
        const what = describeComposite(members);
        report.dropped.push({
          kind: 'reference',
          what,
          item: what.replace(/^Reference /, ''),
          why: `your Table Library already stores ${already.map(describeLink).join(' and ')} on its own, so the composite was not imported.`,
        });
      } else if (members.some((m) => held.has(linkKey(m)))) {
        for (const m of members) keptHere.add(m);
      }
    }
    relationships = relationships.filter((r) => !left.has(r));
    const routed = routeToLibrary(relationships.filter((r) => !keptHere.has(r)), newTables, libraryCopy, input.diagramCopies ?? []);
    const kept = new Set([...keptHere, ...routed.kept]);
    if (input.diagramHoldsNoRelationships && kept.size > 0) {
      // Nowhere to store them: named, not counted (the S5 rule for a DBML diagram).
      const unstored = relationships.filter((r) => kept.has(r));
      const groups = compositeGroupsOf(unstored);
      const grouped = new Set(groups.flat());
      const why = "not stored, because its table's file could not be read.";
      for (const members of groups) {
        const what = describeComposite(members);
        report.dropped.push({ kind: 'reference', what, item: what.replace(/^Reference /, ''), why });
      }
      for (const rel of unstored.filter((r) => !grouped.has(r))) {
        report.dropped.push({ kind: 'reference', what: `Reference ${describeLink(rel)}`, item: describeLink(rel), why });
      }
      relationships = relationships.filter((r) => !kept.has(r));
      kept.clear();
    }
    domainRelationships = relationships.filter((r) => kept.has(r));
    changedLibraryTables = routed.changed.filter((m) => !newTables.includes(m));
    report.relationshipsAlreadyInLibrary = countLinks(relationships.filter((r) => !kept.has(r) && stored.has(r)));
    report.relationshipsInLibrary = countLinks(relationships.filter((r) => !kept.has(r) && !stored.has(r)));
  }

  // ERD Studio's own export marks a one-to-one's FK column `unique` (a composite one
  // with a unique index), which the relationship already says: that is not kept in
  // meta. Any other file declared that key itself, so it stays (a SQL conversion's
  // `UNIQUE` on a one-to-one FK is a key of the source, not an export artefact).
  if (model.erdStudioExport) dropOneToOneUniques(planned, relationships, ctx);
  report.keptInMeta = newTables.reduce((n, t) => n + (hasDbmlMeta(t.meta) ? 1 : 0)
    + (t.columns ?? []).filter((c) => hasDbmlMeta(c.meta)).length, 0);
  report.relationships = countLinks(relationships);
  // A DBML diagram's Refs are all saved `>?` (D18): the required ones are counted, and the note says so.
  if (input.diagramHoldsNoRelationships && report.requiredRefs > 0 && !model.erdStudioExport) {
    report.ledger.push({
      outcome: 'changed',
      unit: 'relationship',
      cause: 'savedOptional',
      what: 'NOT NULL foreign key',
      count: report.requiredRefs,
      detail: 'saved as optional (>?)',
    });
  }

  const viewConfig = planViewConfig(model, planned, input.layout, ctx);
  const description = input.description
    ?? (model.project?.note
      || (model.erdStudioExport ? '' : `Imported from ${input.fileName ? lastSegment(input.fileName) : 'DBML'}.`));
  const document: DbmlImportSubjectAreaDocument = {
    ...buildDraftSubjectAreaDocument({
      domain: input.subjectAreaName,
      layer: input.layer,
      description,
      modelNames: planned.map((p) => p.name),
      relationships: domainRelationships,
    }),
    viewConfig,
  };

  reportFileExtras(model, input.layer, ctx);
  report.newTables = newTables.map((t) => t.name);
  report.reusedTables = planned.filter((p) => p.reused).map((p) => {
    const layer = input.library.layerOf?.(p.name);
    const mapped = new Set([...p.columns.values()].map(normaliseName));
    const extraColumns = (p.library?.columns ?? []).map((c) => c.name).filter((c) => !mapped.has(normaliseName(c)));
    return {
      name: p.name,
      dbmlName: dbmlTableLabel(p.dbml),
      missingColumns: p.dbml.fields.filter((f) => !isPlaceholder(f) && !p.columns.has(f.name)).map((f) => f.name),
      ...(extraColumns.length > 0 ? { extraColumns } : {}),
      ...(layer ? { layer } : {}),
    };
  });

  // A new table named in the plan by its reference (`<schema>.<name>`) is written under its own name, in
  // its own schema folder: its relationships keep naming the tables they point at by reference.
  const ownNames = new Map(planned.filter((p) => p.table && p.ownName !== undefined).map((p) => [p.table!, p.ownName!]));
  const changedRefs = new Map(changedLibraryTables.flatMap((t) => (copyRefs.has(t) ? [[t, copyRefs.get(t)!] as const] : [])));
  /** Each planned new table → the table the plan creates (under its own name). */
  const created = new Map(newTables.map((t) => [t, ownNames.has(t) ? { ...t, name: ownNames.get(t)! } : t]));
  const sampleData = planSampleRows(model, planned, created, input.sampleRows === true, report);
  return {
    subjectAreaName: input.subjectAreaName,
    layer: input.layer,
    modelNames: planned.map((p) => p.name),
    newTables: newTables.map((t) => created.get(t)!),
    reusedTables: planned.filter((p) => p.reused).map((p) => p.name),
    relationships,
    changedLibraryTables,
    ...(changedRefs.size > 0 ? { changedLibraryRefs: changedRefs } : {}),
    document,
    report,
    ...(sampleData.size > 0 ? { sampleData } : {}),
  };
}

/**
 * The sample rows (D37) the import keeps, by the table it creates, and what
 * the report says of every `Records` block: kept for a new table in a DBML
 * project (its columns renamed as the table's, a column the import drops
 * dropped with them, an enum reference as text, at most the first
 * `SAMPLE_ROWS_LIMIT` rows, any row after the first that would start with a
 * sign left out when no column can lead), else not imported, with why. The
 * report names tables and counts only, never a value.
 */
function planSampleRows(
  model: DbmlModel,
  planned: readonly PlannedTable[],
  created: ReadonlyMap<SemanticTable, SemanticTable>,
  keep: boolean,
  report: DbmlImportReport,
): Map<SemanticTable, SampleData> {
  const out = new Map<SemanticTable, SampleData>();
  const kept: string[] = [];
  let enumCells = 0;
  const notImported: DbmlImportDropped[] = [];
  for (const records of model.records) {
    const p = planned.find((t) => t.dbml.schema === records.schema && t.dbml.name === records.table);
    const label = dbmlTableLabel({ schema: records.schema, name: records.table });
    const what = `Sample data for ${label} (${plural(records.totalRows, 'row')})`;
    if (p?.reused) {
      notImported.push({ kind: 'records', what, item: label, why: `your Table Library's ${p.name} is used as it is, so its file is not changed.` });
      continue;
    }
    if (!keep) {
      notImported.push({ kind: 'records', what, item: label, why: 'this project stores tables as YAML, which has no place for sample rows.' });
      continue;
    }
    const table = p?.table ? created.get(p.table) : undefined;
    if (!p || !table) continue;
    const rows = keptSampleRows(records, p.columns);
    if (!rows) continue;
    out.set(table, rows.data);
    // By its name in the plan (`<schema>.<name>` when another table shares the name), as the rest of the report names it.
    kept.push(p.name);
    enumCells += rows.enumCells;
    if (records.totalRows > records.rows.length) {
      notImported.push({ kind: 'records', what: `Sample data for ${p.name}`, item: p.name, why: `kept the first ${records.rows.length} of ${records.totalRows} rows.` });
    }
    if (rows.leftOut > 0) {
      notImported.push({
        kind: 'records',
        what: `Sample data for ${p.name}`,
        item: p.name,
        why: `${plural(rows.leftOut, 'row')} left out, because DBML 9 and 10 tools reject a row that starts with a minus or plus sign.`,
      });
    }
  }
  if (kept.length > 0) report.notes.push(`Sample data kept for ${plural(kept.length, 'table')} (${someOf(kept)}).`);
  if (enumCells > 0) report.notes.push(`${plural(enumCells, 'sample value that named an enum was', 'sample values that named an enum were')} written as text.`);
  report.dropped.push(...notImported);
  return out;
}

/**
 * One block's rows as the new table keeps them: the columns the import kept
 * (`columns`: the file's column name → the table's), the rows in the order
 * `renderRecordsBlock` keeps them (rows that would start with a sign left
 * out), an enum reference as text. Undefined when no column or no row is left.
 */
function keptSampleRows(records: DbmlRecords, columns: ReadonlyMap<string, string>): { data: SampleData; enumCells: number; leftOut: number } | undefined {
  const at: number[] = [];
  const names: string[] = [];
  records.columns.forEach((name, i) => {
    const to = columns.get(name);
    if (to === undefined || names.includes(to)) return;
    at.push(i);
    names.push(to);
  });
  if (names.length === 0 || records.rows.length === 0) return undefined;
  const projected = records.rows.map((row) => at.map((i) => row[i] ?? null));
  const order = sampleRowsWriteOrder(names.length, projected);
  let enumCells = 0;
  const rows = order.rows.map((r) => projected[r].map((cell): SampleCell | null => {
    if (cell?.kind !== 'enum') return cell;
    enumCells++;
    return sampleCellAsText(cell);
  }));
  return { data: { columns: names, rows, totalRows: rows.length }, enumCells, leftOut: order.leftOut };
}

/**
 * Take out the `unique` a rich export adds to a one-to-one's FK column, or
 * the unnamed unique index it adds over a composite one's columns.
 */
function dropOneToOneUniques(planned: readonly PlannedTable[], relationships: readonly Relationship[], ctx: Pick<Context, 'declaredUnique' | 'declaredUniqueIndexes'>): void {
  const groups = new Map<string, Relationship[]>();
  for (const rel of relationships) {
    if (rel.cardinality !== 'one-to-one') continue;
    const key = `${normaliseName(rel.fromModel)}\u0000${rel.compositeKey ?? `${normaliseName(rel.fromColumn)}\u0001${normaliseName(rel.toModel)}`}`;
    groups.set(key, [...(groups.get(key) ?? []), rel]);
  }
  for (const members of groups.values()) {
    const table = planned.find((p) => p.name === members[0].fromModel)?.table;
    if (!table) continue;
    if (members.length === 1) {
      const column = table.columns?.find((c) => c.name === members[0].fromColumn);
      const extras = dbmlMetaOf(column?.meta);
      if (column && extras?.unique === true && !ctx.declaredUnique.has(column)) {
        delete extras.unique;
        column.meta = tidyDbmlMeta(column.meta!);
        if (Object.keys(column.meta).length === 0) delete column.meta;
      }
      continue;
    }
    const extras = dbmlMetaOf(table.meta);
    if (!extras || !Array.isArray(extras.indexes)) continue;
    const wanted = members.map((m) => normaliseName(m.fromColumn)).sort().join('\u0000');
    // The source's own unique index over these columns (in meta_json) is a key, not the export's addition:
    // only a second copy of it, the one the export wrote for the one-to-one, goes.
    const copies = extras.indexes.filter((i) => isBareUniqueIndexOver(i, wanted)).length;
    if (ctx.declaredUniqueIndexes.get(table)?.has(wanted) && copies < 2) continue;
    const at = extras.indexes.findIndex((i) => {
      if (!i || typeof i !== 'object' || Array.isArray(i)) return false;
      const keys = Object.keys(i).sort().join(',');
      const cols = Array.isArray(i.columns) ? i.columns.map((c) => normaliseName(String(c))).sort().join('\u0000') : '';
      return keys === 'columns,unique' && i.unique === true && cols === wanted;
    });
    if (at === -1) continue;
    extras.indexes.splice(at, 1);
    if (extras.indexes.length === 0) delete extras.indexes;
    table.meta = tidyDbmlMeta(table.meta!);
    if (Object.keys(table.meta).length === 0) delete table.meta;
  }
}

/** A unique index with no name, type or note over exactly `wanted` (normalised names, sorted, NUL-joined): what an export adds. */
function isBareUniqueIndexOver(i: unknown, wanted: string): boolean {
  if (!i || typeof i !== 'object' || Array.isArray(i)) return false;
  const index = i as Record<string, unknown>;
  const keys = Object.keys(index).sort().join(',');
  const cols = Array.isArray(index.columns) ? index.columns.map((c) => normaliseName(String(c))).sort().join('\u0000') : '';
  return keys === 'columns,unique' && index.unique === true && cols === wanted;
}

/** The unique indexes `meta` (an export's `meta_json`) declares, each as its normalised column names, sorted, NUL-joined. */
function declaredUniqueIndexKeys(meta: Meta): Set<string> {
  const out = new Set<string>();
  const indexes = dbmlMetaOf(meta)?.indexes;
  if (!Array.isArray(indexes)) return out;
  for (const i of indexes) {
    if (!i || typeof i !== 'object' || Array.isArray(i) || i.unique !== true || i.pk === true || !Array.isArray(i.columns)) continue;
    out.add(i.columns.map((c) => normaliseName(String(c))).sort().join('\u0000'));
  }
  return out;
}

/**
 * The indexes an export's `meta_json` declares (`meta`), in their own order
 * and spelling, then each index of the table's `indexes` block that is not
 * one of them (the same columns in any order, both unique or both not).
 */
function withExportIndexes(meta: Meta, block: MetaValue[]): MetaValue[] {
  const declared = dbmlMetaOf(meta)?.indexes;
  if (!Array.isArray(declared) || declared.length === 0) return block;
  const keyOf = (i: MetaValue): string | undefined => {
    if (!i || typeof i !== 'object' || Array.isArray(i) || !Array.isArray(i.columns)) return undefined;
    return `${i.unique === true ? 'unique' : ''}\u0001${i.columns.map((c) => normaliseName(String(c))).sort().join('\u0000')}`;
  };
  const have = new Set(declared.map(keyOf).filter((k): k is string => k !== undefined));
  return [...declared, ...block.filter((i) => { const k = keyOf(i); return k === undefined || !have.has(k); })];
}

/** `meta.dbml` when it is a map. */
function dbmlMetaOf(meta: Meta | undefined): Record<string, MetaValue> | undefined {
  const value = meta?.[DBML_META_KEY];
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

/** `meta` without an emptied `dbml` map. */
function tidyDbmlMeta(meta: Meta): Meta {
  const extras = dbmlMetaOf(meta);
  if (!extras || Object.keys(extras).length > 0) return meta;
  const rest = { ...meta };
  delete rest[DBML_META_KEY];
  return rest;
}

function lastSegment(fileName: string): string {
  return fileName.split(/[\\/]/).pop() ?? fileName;
}

function hasDbmlMeta(meta: Meta | undefined): boolean {
  return !!meta && DBML_META_KEY in meta;
}

/** A table's imported name, and the library table it is when it reuses one. */
interface PlannedName {
  name: string;
  /** The library's table (its spelling, or its library reference) this file table is: referenced, never created. Null: a new table. */
  reuse: string | null;
  /**
   * A new table's name in the plan where it differs from `name` (DBML
   * diagrams only): `<schema>.<name>`, because another table of the file or
   * the library has its name in another schema folder. Its relationships,
   * position and diagram member name it so; its file is still `name`.
   */
  ref?: string;
}

/**
 * Each column's imported name: names as the file writes them first, then
 * the changed ones, as for tables (planTableNames), so a cleaned-up
 * `order-id` never takes `order_id`'s own name; `_2`, `_3`… for the rest.
 */
function plannedColumnNames(fields: readonly DbmlField[], used: Set<string> = new Set()): Map<DbmlField, string> {
  const columnNames = new Map<DbmlField, string>();
  for (const keptAsWritten of [true, false]) {
    for (const field of fields) {
      const candidate = sanitiseDbmlColumnName(field.name);
      if ((candidate === field.name) === keptAsWritten) columnNames.set(field, freeName(candidate, used));
    }
  }
  return columnNames;
}

/** A table's columns as the import would name them (planTable's own rule), lower-cased: what "the same columns" compares (#269). */
function fileColumnKeys(table: DbmlTable): Set<string> {
  return new Set([...plannedColumnNames(table.fields.filter((f) => !isPlaceholder(f))).values()].map(normaliseName));
}

/** Whether a library table has exactly `columns`, by name (types, keys and notes are not compared). */
function hasSameColumns(table: SemanticTable, columns: ReadonlySet<string>): boolean {
  const own = new Set((table.columns ?? []).map((c) => normaliseName(c.name)));
  return own.size === columns.size && [...columns].every((c) => own.has(c));
}

/**
 * Each table's imported name: its own when valid and unique; the nearest
 * valid name otherwise; `{schema}_{name}` when another table in the file has
 * the same name in another schema or case; then `_2`, `_3`… for what is left.
 * A name kept as the file writes it is handed out first, so a renamed table
 * (`"dim-customer"` → `dim_customer`) never takes the name of a table the
 * file really calls that.
 *
 * A name the file writes that the Table Library already has (#269) is that
 * library table only when it has the same columns (or its file cannot be
 * read, when it is taken on trust). Otherwise an earlier import's own copy
 * with the same columns ({@link DbmlImportLibrary.earlierCopiesOf}) is
 * reused; failing that, under `sameName: 'reuse'` the library's table is,
 * and by default the table is its own: `{diagram}_{name}`, steered clear of
 * the library like any made-up name.
 *
 * For a DBML diagram (`schemaScopedNames`) a table is its schema folder and
 * name: tables of one name in different schemas keep it (only two of one
 * schema, or one with no schema beside the layer's own, are told apart by
 * `{schema}_{name}`), and the library's table of that name is the same table
 * only in the same schema folder; one in another schema folder is another
 * table, and the plan names both `<schema>.<name>` ({@link PlannedName.ref}).
 */
function planTableNames(
  tables: readonly DbmlTable[],
  input: Pick<PlanDbmlImportInput, 'library' | 'subjectAreaName' | 'sameName' | 'schemaScopedNames' | 'layer'>,
  ctx: Context,
): PlannedName[] {
  const { library } = input;
  const policy = input.sameName ?? 'auto';
  const scoped = input.schemaScopedNames === true;
  /** The schema folder a table goes to: its own schema, else the layer's (lower case, for comparing). */
  const folderOf = (t: DbmlTable): string => normaliseName(t.schema || input.layer);
  const groups = new Map<string, number>();
  const groupOf = (t: DbmlTable): string => (scoped ? `${folderOf(t)}\u0000${normaliseName(t.name)}` : normaliseName(t.name));
  for (const t of tables) groups.set(groupOf(t), (groups.get(groupOf(t)) ?? 0) + 1);
  const sameName = (t: DbmlTable): boolean => groups.get(groupOf(t))! > 1;
  /**
   * The library's table this one is, by its name as the library spells it (or its library reference
   * where two schema folders share it): any of the name; for a DBML diagram, the one in the table's own
   * schema folder, or a YAML table of the name (a YAML table's name is unique across the project). A
   * table the file writes with no schema names none: like any bare name, it is the library's one table
   * of that name when only one has it (#269 asks about it as before), and a table of its own otherwise.
   */
  const findInLibrary = (t: DbmlTable, name = t.name): string | null => {
    if (!scoped || !library.tablesNamed) return library.findTableName(name);
    const named = library.tablesNamed(name);
    const same = named.find((n) => n.schema === '' || normaliseName(n.schema) === folderOf(t));
    if (same) return same.ref;
    return !t.schema && named.length === 1 ? named[0].ref : null;
  };
  /**
   * The library's `t_<name>` for a name that begins with a digit: what every import called the table
   * before #467, when a name had to start with a letter. The SQL and Power BI imports kept no record of
   * the first name, so the same columns are what tells it from a table really called that (as does the
   * file having one of its own). Null when there is none; one with other columns gets a note.
   */
  const prefixedCopyOf = (t: DbmlTable): string | null => {
    const old = `t_${t.name}`;
    if (!/^[0-9]/.test(t.name) || tables.some((other) => normaliseName(other.name) === normaliseName(old))) return null;
    const hit = findInLibrary(t, old);
    const own = hit === null ? undefined : library.getTable(hit);
    if (hit === null || !own) return null;
    if (hasSameColumns(own, fileColumnKeys(t))) {
      ctx.report.notes.push(`${dbmlTableLabel(t)}: your Table Library has it as ${hit}, the name an earlier import gave it, so that table is used. You can now rename it to ${t.name}.`);
      return hit;
    }
    ctx.report.notes.push(`${dbmlTableLabel(t)}: your Table Library also has ${hit}, with other columns. If an earlier import made it from this table, you may want to keep only one of the two.`);
    return null;
  };
  /** Per table: the library table it is (a name the file wrote), an earlier copy it reuses, or the library table it steers clear of. */
  const libraryHit: Array<string | null> = tables.map(() => null);
  const earlierCopy: Array<string | null> = tables.map(() => null);
  const clashesWith: Array<string | null> = tables.map(() => null);
  const separateName = (t: DbmlTable): string => sanitiseDbmlTableName(`${input.subjectAreaName}_${sanitiseDbmlTableName(t.name)}`);
  const candidates = tables.map((t, i) => {
    const base = sanitiseDbmlTableName(t.name);
    if (sameName(t) && t.schema) return sanitiseDbmlTableName(`${t.schema}_${base}`);
    const hit = base === t.name ? findInLibrary(t) : null;
    if (hit === null) {
      // A DBML diagram: an earlier import kept this table as its own copy (`ccc_addresse`, alias `addresse`)
      // in the same schema, before two schemas could each have the name. Same columns: that copy, never a second.
      if (scoped && base === t.name) {
        const columns = fileColumnKeys(t);
        const copy = (library.earlierCopiesOf?.(t.name) ?? [])
          .sort((a, b) => a.localeCompare(b, 'en'))
          .find((n) => {
            const c = library.getTable(n);
            return !!c && normaliseName(c.schema ?? '') === folderOf(t) && hasSameColumns(c, columns);
          });
        if (copy !== undefined) { earlierCopy[i] = copy; return copy; }
      }
      const prefixed = base === t.name ? prefixedCopyOf(t) : null;
      if (prefixed !== null) { earlierCopy[i] = prefixed; return prefixed; }
      return base;
    }
    const own = library.getTable(hit);
    if (!own) {
      // Nothing to compare: the library's table is taken on trust, as before (a file mid-merge is not a reason to copy it).
      libraryHit[i] = hit;
      ctx.report.notes.push(`${dbmlTableLabel(t)}: your Table Library's ${hit} could not be read to compare its columns, so it is used as it is.`);
      return base;
    }
    const columns = fileColumnKeys(t);
    if (hasSameColumns(own, columns)) { libraryHit[i] = hit; return base; }
    // An earlier import's copy with these columns loses nothing, whichever the answer.
    const copy = (library.earlierCopiesOf?.(t.name) ?? [])
      .filter((n) => normaliseName(n) !== normaliseName(hit))
      .sort((a, b) => a.localeCompare(b, 'en'))
      .find((n) => { const c = library.getTable(n); return !!c && hasSameColumns(c, columns); });
    if (copy !== undefined) { earlierCopy[i] = copy; clashesWith[i] = hit; return copy; }
    if (policy === 'reuse') { libraryHit[i] = hit; return base; }
    clashesWith[i] = hit;
    return separateName(t);
  });
  // The names handed out: one set for the file, or (a DBML diagram) one per schema folder, where a name is unique.
  const usedNames = new Map<string, Set<string>>();
  const usedFor = (t: DbmlTable): Set<string> => {
    const key = scoped ? folderOf(t) : '';
    let set = usedNames.get(key);
    if (!set) usedNames.set(key, (set = new Set<string>()));
    return set;
  };
  const names: string[] = new Array(tables.length);
  // Names as the file writes them (and earlier copies reused) first, then the changed ones, each in file order.
  for (const keptAsWritten of [true, false]) {
    candidates.forEach((_candidate, i) => {
      const used = usedFor(tables[i]);
      const copy = earlierCopy[i];
      if (copy !== null && keptAsWritten) {
        if (!used.has(normaliseName(copy))) { names[i] = copy; used.add(normaliseName(copy)); return; }
        // Another table of the file already is that copy: this one is its own.
        earlierCopy[i] = null;
        candidates[i] = separateName(tables[i]);
        return;
      }
      if (copy !== null) return;
      // Only a name the file wrote may be a library table (planTable reuses it);
      // a name made up here steers clear of the library instead.
      const madeUp = (n: string): boolean => n !== tables[i].name && library.findTableName(n) !== null;
      if ((candidates[i] === tables[i].name) === keptAsWritten) names[i] = freeName(candidates[i], used, madeUp);
    });
  }
  /**
   * A new table's name in the plan (a DBML diagram): `<schema>.<name>` where another table of the
   * file, or of the library, has its name in another schema folder; else its name.
   */
  const refOf = (i: number, name: string): string | undefined => {
    if (!scoped) return undefined;
    const t = tables[i];
    const others = names.filter((n, j) => j !== i && libraryHit[j] === null && earlierCopy[j] === null
      && normaliseName(n) === normaliseName(name) && folderOf(tables[j]) !== folderOf(t));
    const inLibrary = (library.tablesNamed?.(name) ?? []).some((n) => n.schema !== '' && normaliseName(n.schema) !== folderOf(t));
    return others.length > 0 || inLibrary ? `${t.schema || input.layer}.${name}` : undefined;
  };
  return names.map((name, i) => {
    const copy = earlierCopy[i];
    if (copy !== null) return { name: copy, reuse: copy };
    const hit = libraryHit[i];
    if (name === tables[i].name) {
      const ref = hit === null ? refOf(i, name) : undefined;
      return { name, reuse: hit, ...(ref !== undefined ? { ref } : {}) };
    }
    const clash = clashesWith[i] !== null && candidates[i] !== tables[i].name ? clashesWith[i] : null;
    const layer = clash !== null ? library.layerOf?.(clash) : undefined;
    ctx.report.renamed.push({
      kind: 'table',
      table: name,
      from: dbmlTableLabel(tables[i]),
      to: name,
      reason: clash !== null ? 'in-library' : sameName(tables[i]) ? 'same-name' : 'invalid-name',
      ...(clash !== null ? { inLibrary: { name: clash, ...(layer ? { layer } : {}) } } : {}),
    });
    const ref = refOf(i, name);
    return { name, reuse: null, ...(ref !== undefined ? { ref } : {}) };
  });
}

function isPlaceholder(field: DbmlField): boolean {
  return field.properties[DBML_RICH_PLACEHOLDER_PROPERTY] !== undefined;
}

/** Text that reads as `true` (`'true'`, any case). */
const isTrue = (value: string): boolean => value.trim().toLowerCase() === 'true';

/**
 * `meta_json`'s value as meta entries, read as a model file's `meta:` is
 * (`readMeta`: numbers carried as their text, every key an own entry,
 * `__proto__` included), or undefined when it is not a JSON object.
 */
function metaFromJson(textValue: string): Meta | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(textValue);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  return readMeta(parsed) ?? {};
}

/** Merge `extras` into `meta.dbml` (what `meta_json` brought back first, then this file's own). */
function withDbmlMeta(meta: Meta, extras: Record<string, MetaValue>): Meta {
  if (Object.keys(extras).length === 0) return meta;
  const current = meta[DBML_META_KEY];
  const base = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  return { ...meta, [DBML_META_KEY]: { ...base, ...extras } };
}

/** The properties ERD Studio reads off a table or column that are not its own: kept under `meta.dbml.properties`. */
type Unknown = Record<string, string>;

/** Whether a bare property name (`meta_owner`) is one of the `meta_` properties. */
const isMetaProperty = (bare: string): boolean =>
  bare === DBML_RICH_META_JSON_PROPERTY || (bare.startsWith(DBML_RICH_META_PREFIX) && bare.length > DBML_RICH_META_PREFIX.length);

const TABLE_PROPERTY_NAMES: ReadonlySet<string> = new Set(Object.values(DBML_RICH_TABLE_PROPERTIES));
const COLUMN_PROPERTY_NAMES: ReadonlySet<string> = new Set(Object.values(DBML_RICH_COLUMN_PROPERTIES));
const readsTableProperty = (bare: string): boolean =>
  TABLE_PROPERTY_NAMES.has(bare) || rationaleKeyOf(bare) !== undefined || isMetaProperty(bare);
const readsColumnProperty = (bare: string): boolean => COLUMN_PROPERTY_NAMES.has(bare) || isMetaProperty(bare);

/**
 * The plain property names ERD Studio reads that the file also writes with
 * the `erd_` prefix (`grain` beside `erd_grain`). The prefix is there for a
 * team whose own properties use the plain name, so the prefixed one is read
 * and the plain one is the team's own, kept in `meta.dbml.properties`,
 * whichever comes first.
 */
function shadowedByPrefix(properties: DbmlProperties, reads: (bare: string) => boolean): Set<string> {
  const shadowed = new Set<string>();
  for (const key of Object.keys(properties)) {
    const bare = bareDbmlProperty(key);
    if (bare !== key && Object.hasOwn(properties, bare) && reads(bare)) shadowed.add(bare);
  }
  return shadowed;
}

function shadowedNote(label: string, key: string): string {
  return `${label}: both ${key} and ${DBML_RICH_PROPERTY_PREFIX}${key} are set. ERD Studio read ${DBML_RICH_PROPERTY_PREFIX}${key}; ${key} was kept in meta.${DBML_META_KEY}.`;
}

function planTable(dbml: DbmlTable, planned: PlannedName, library: DbmlImportLibrary, ctx: Context): PlannedTable {
  // planTableNames decided whether it is a library table (#269): a made-up name never is.
  const { name } = planned;
  const libraryName = planned.reuse;
  const columns = new Map<string, string>();
  const primaryKey = new Set<string>();
  const label = dbmlTableLabel(dbml);

  if (libraryName !== null) {
    // Used as the library has it: map DBML columns onto the library's spelling where they exist.
    // A library file that cannot be read is still the table: its columns are taken on trust.
    const libraryTable = library.getTable(libraryName);
    for (const field of dbml.fields) {
      if (isPlaceholder(field)) continue;
      const wanted = sanitiseDbmlColumnName(field.name);
      if (!libraryTable) { columns.set(field.name, wanted); continue; }
      const existing = libraryTable.columns?.find((c) => normaliseName(c.name) === normaliseName(wanted));
      if (existing) columns.set(field.name, existing.name);
    }
    for (const c of libraryTable?.columns ?? []) if (c.isPrimaryKey) primaryKey.add(normaliseName(c.name));
    return { dbml, name: libraryName, library: libraryTable, reused: true, columns, primaryKey };
  }

  // Columns: placeholder dropped, names made valid and unique.
  const used = new Set<string>();
  const kept = dbml.fields.filter((f) => !isPlaceholder(f));
  const pkIndexColumns = new Set(
    dbml.indexes.filter((i) => i.pk).flatMap((i) => i.columns.filter((c) => !c.expression).map((c) => c.value)),
  );
  const table: SemanticTable = { name };
  if (dbml.schema) table.schema = dbml.schema;

  const tableUnknown: Unknown = {};
  let meta: Meta = {};
  const rationale: Rationale = {};
  const shadowed = shadowedByPrefix(dbml.properties, readsTableProperty);
  for (const [key, value] of Object.entries(dbml.properties)) {
    const bare = bareDbmlProperty(key);
    const rationaleKey = rationaleKeyOf(key);
    if (shadowed.has(key)) {
      setMetaEntry(tableUnknown, key, value);
      ctx.report.notes.push(shadowedNote(label, key));
    } else if (bare === DBML_RICH_TABLE_PROPERTIES.role) {
      // A table file keeps any role text it holds, so ERD Studio's own export
      // carries one back as it is; another tool's `role` must be one of ours.
      if (isValidTableRole(value) || (ctx.erdStudioExport && value.trim() !== '')) table.modelRole = value as TableRole;
      else {
        setMetaEntry(tableUnknown, key, value);
        ctx.report.notes.push(`${label}: "${value}" is not an ERD Studio table role, so it was kept in meta.${DBML_META_KEY}.`);
      }
    } else if (bare === DBML_RICH_TABLE_PROPERTIES.schema && dbml.schema === null && value !== '') {
      // The export says `public` this way: DBML reads `Table public.x` as no schema.
      table.schema = value;
    } else if (bare === DBML_RICH_TABLE_PROPERTIES.schema && value === dbml.schema) {
      // Says what the table name already does.
    } else if (bare === DBML_RICH_TABLE_PROPERTIES.grain) {
      table.grain = value;
    } else if (bare === DBML_RICH_TABLE_PROPERTIES.alias) {
      if (isValidTableAlias(value)) table.alias = value;
      else {
        setMetaEntry(tableUnknown, key, value);
        ctx.report.notes.push(`${label}: "${value}" cannot be a warehouse table name, so it was kept in meta.${DBML_META_KEY}.`);
      }
    } else if (rationaleKey) {
      rationale[rationaleKey] = value;
    } else if (bare === DBML_RICH_META_JSON_PROPERTY) {
      const entries = metaFromJson(value);
      if (entries) meta = { ...meta, ...entries };
      else {
        setMetaEntry(tableUnknown, key, value);
        ctx.report.notes.push(`${label}: ${key} is not valid JSON, so it was kept as text in meta.${DBML_META_KEY}.`);
      }
    } else if (bare.startsWith(DBML_RICH_META_PREFIX) && bare.length > DBML_RICH_META_PREFIX.length) {
      setMetaEntry(meta, bare.slice(DBML_RICH_META_PREFIX.length), value);
    } else {
      setMetaEntry(tableUnknown, key, value);
    }
  }

  const tableExtras: Record<string, MetaValue> = {};
  if (name !== dbml.name) {
    if (!table.alias && isValidTableAlias(dbml.name)) table.alias = dbml.name;
    else tableExtras.name = dbml.name;
  }
  if (dbml.alias) tableExtras.alias = dbml.alias;
  if (dbml.headerColor) tableExtras.header_color = dbml.headerColor;

  if (dbml.note) table.description = dbml.note;
  const columnNames = plannedColumnNames(kept, used);
  table.columns = kept.map((field) => {
    const columnName = columnNames.get(field)!;
    columns.set(field.name, columnName);
    if (columnName !== field.name) {
      const valid = sanitiseDbmlColumnName(field.name) === field.name;
      ctx.report.renamed.push({ kind: 'column', table: name, from: field.name, to: columnName, reason: valid ? 'duplicate' : 'invalid-name' });
    }
    const column = planColumn(field, columnName, `${label}.${field.name}`, ctx);
    if (field.pk || pkIndexColumns.has(field.name)) {
      column.isPrimaryKey = true;
      primaryKey.add(normaliseName(columnName));
    }
    return column;
  });
  // A table without columns (an export's placeholder dropped) has none, as its file reads back.
  if (table.columns.length === 0) delete table.columns;
  // The primary key's own name (`(a, b) [pk, name: 'x_pkey']`), type and note: kept, as other indexes' are.
  const pkIndex = dbml.indexes.find((i) => i.pk && (i.name || i.type || i.note));
  if (pkIndex) {
    const out: Record<string, MetaValue> = {};
    if (pkIndex.name) out.name = pkIndex.name;
    if (pkIndex.type) out.type = pkIndex.type;
    if (pkIndex.note) out.note = pkIndex.note;
    tableExtras.primary_key = out;
  }
  const nonPk = dbml.indexes.filter((i) => !i.pk);
  if (nonPk.length > 0) {
    tableExtras.indexes = nonPk.map((i) => {
      const out: Record<string, MetaValue> = {
        columns: i.columns.map((c) => (c.expression ? `\`${c.value}\`` : columns.get(c.value) ?? c.value)),
      };
      if (i.unique) out.unique = true;
      if (i.name) out.name = i.name;
      if (i.type) out.type = i.type;
      if (i.note) out.note = i.note;
      return out;
    });
  }
  if (dbml.checks.length > 0) tableExtras.checks = dbml.checks.map(checkValue);
  if (Object.keys(tableUnknown).length > 0) tableExtras.properties = tableUnknown;

  if (Object.keys(rationale).length > 0) table.rationale = rationale;
  const declared = declaredUniqueIndexKeys(meta);
  if (declared.size > 0) ctx.declaredUniqueIndexes.set(table, declared);
  // A rich export carries the source's indexes in meta_json and writes in its `indexes`
  // block only the unique index it adds for a composite one-to-one: that block adds to
  // the source's list, never replaces it (an index it does not name would be lost, and a
  // declared one would come back in the Ref's column order).
  if (ctx.erdStudioExport && Array.isArray(tableExtras.indexes)) tableExtras.indexes = withExportIndexes(meta, tableExtras.indexes);
  meta = withDbmlMeta(meta, tableExtras);
  if (Object.keys(meta).length > 0) table.meta = meta;
  // Named in the plan by its reference where another schema folder has its name (its file is still `name`).
  if (planned.ref !== undefined) {
    table.name = planned.ref;
    return { dbml, name: planned.ref, table, reused: false, columns, primaryKey, ownName: name };
  }
  return { dbml, name, table, reused: false, columns, primaryKey };
}

function checkValue(check: { expression: string; name?: string }): MetaValue {
  return check.name ? { name: check.name, expression: check.expression } : check.expression;
}

const SCD_TYPES: Record<string, 0 | 1 | 2> = { '0': 0, '1': 1, '2': 2 };
const ADDITIVE_TYPES = new Set<NonNullable<ColumnDef['additiveType']>>(['additive', 'semi-additive', 'non-additive']);

function planColumn(field: DbmlField, name: string, label: string, ctx: Context): ColumnDef {
  const column: ColumnDef = { name, dataType: field.type, description: field.note };
  const unknown: Unknown = {};
  let meta: Meta = {};
  const shadowed = shadowedByPrefix(field.properties, readsColumnProperty);
  for (const [key, value] of Object.entries(field.properties)) {
    const bare = bareDbmlProperty(key);
    if (shadowed.has(key)) {
      setMetaEntry(unknown, key, value);
      ctx.report.notes.push(shadowedNote(label, key));
    } else if (bare === DBML_RICH_COLUMN_PROPERTIES.naturalKey) {
      if (isTrue(value)) column.isNaturalKey = true;
    } else if (bare === DBML_RICH_COLUMN_PROPERTIES.foreignKey) {
      if (isTrue(value)) column.isForeignKey = true;
    } else if (bare === DBML_RICH_COLUMN_PROPERTIES.scdType) {
      const scd = SCD_TYPES[value.trim()];
      if (scd !== undefined) column.scdType = scd;
      else {
        setMetaEntry(unknown, key, value);
        ctx.report.notes.push(`${label}: SCD type "${value}" is not 0, 1 or 2, so it was kept in meta.${DBML_META_KEY}.`);
      }
    } else if (bare === DBML_RICH_COLUMN_PROPERTIES.additiveType) {
      const additive = value.trim() as NonNullable<ColumnDef['additiveType']>;
      if (ADDITIVE_TYPES.has(additive)) column.additiveType = additive;
      else {
        setMetaEntry(unknown, key, value);
        ctx.report.notes.push(`${label}: additive type "${value}" is not additive, semi-additive or non-additive, so it was kept in meta.${DBML_META_KEY}.`);
      }
    } else if (bare === DBML_RICH_META_JSON_PROPERTY) {
      const entries = metaFromJson(value);
      if (entries) meta = { ...meta, ...entries };
      else {
        setMetaEntry(unknown, key, value);
        ctx.report.notes.push(`${label}: ${key} is not valid JSON, so it was kept as text in meta.${DBML_META_KEY}.`);
      }
    } else if (bare.startsWith(DBML_RICH_META_PREFIX) && bare.length > DBML_RICH_META_PREFIX.length) {
      setMetaEntry(meta, bare.slice(DBML_RICH_META_PREFIX.length), value);
    } else {
      setMetaEntry(unknown, key, value);
    }
  }

  // A `unique` the export's meta_json carries is the source's own key (see dropOneToOneUniques).
  if (dbmlMetaOf(meta)?.unique === true) ctx.declaredUnique.add(column);
  const extras: Record<string, MetaValue> = {};
  if (name !== field.name) extras.name = field.name;
  if (field.notNull) extras.not_null = true;
  if (field.unique) extras.unique = true;
  if (field.increment) extras.increment = true;
  if (field.default) extras.default = field.default.type === 'expression' ? `\`${field.default.value}\`` : field.default.value;
  if (field.checks.length > 0) extras.checks = field.checks.map(checkValue);
  if (Object.keys(unknown).length > 0) extras.properties = unknown;
  meta = withDbmlMeta(meta, extras);
  if (Object.keys(meta).length > 0) column.meta = meta;
  return column;
}

/**
 * Enum values for columns of an enum type (`meta.dbml.enum`: each value's
 * name, or `{ name, note }` for one with a note), once every table is
 * planned. A type name without a schema is one in `public`, as DBML reads it.
 * An enum no new column has is reported: its values are kept nowhere else.
 */
function applyEnums(model: DbmlModel, planned: readonly PlannedTable[], ctx: Context): void {
  if (model.enums.length === 0) return;
  const byType = new Map<string, DbmlEnum>();
  for (const e of model.enums) {
    byType.set(e.schema ? `${e.schema}.${e.name}` : e.name, e);
    if (!e.schema || e.schema === 'public') byType.set(e.name, e);
  }
  const used = new Set<DbmlEnum>();
  for (const p of planned) {
    if (!p.table) continue;
    for (const field of p.dbml.fields) {
      const found = byType.get(field.type) ?? byType.get(field.type.replace(/^public\./, ''));
      if (!found) continue;
      const column = p.table.columns?.find((c) => c.name === p.columns.get(field.name));
      if (!column) continue;
      column.meta = withDbmlMeta(column.meta ?? {}, { enum: found.values.map(enumValue) });
      used.add(found);
    }
  }
  const usedLabels = model.enums.filter((e) => used.has(e)).map((e) => (e.schema ? `${e.schema}.${e.name}` : e.name));
  if (usedLabels.length > 0) {
    // Kept, in another form: the values on each column of the type, never an Enum block (D19).
    const one = usedLabels.length === 1;
    ctx.report.notes.push(`${plural(usedLabels.length, 'enum')} (${someOf(usedLabels, 3)}) ${one ? 'is' : 'are'} kept as the values on the columns of ${one ? 'its type' : 'their types'}, not as ${one ? 'an Enum block' : 'Enum blocks'}: other DBML tools see only the type name.`);
    for (const label of usedLabels) {
      ctx.report.ledger.push({ outcome: 'skipped', unit: 'object', cause: 'noField', what: 'Enum block', count: 1, where: { table: label }, detail: 'its values are kept on the columns of its type' });
    }
  }
  for (const e of model.enums) {
    if (used.has(e)) continue;
    const label = e.schema ? `${e.schema}.${e.name}` : e.name;
    ctx.report.dropped.push({
      kind: 'enum',
      what: `Enum ${label} (${plural(e.values.length, 'value')})`,
      item: label,
      why: 'ERD Studio keeps an enum\'s values on the columns of its type, and no table this import creates has one.',
    });
  }
}

function enumValue(value: DbmlEnumValue): MetaValue {
  return value.note ? { name: value.name, note: value.note } : value.name;
}

/** Finds a planned table from a DBML reference (schema and name as the file writes them). */
type TableLookup = (schema: string | null, name: string) => PlannedTable | undefined;

function tableLookup(planned: readonly PlannedTable[]): TableLookup {
  const schemaKey = (schema: string | null): string => (schema === null || schema === 'public' ? '' : schema);
  return (schema, name) =>
    planned.find((p) => p.dbml.name === name && schemaKey(p.dbml.schema) === schemaKey(schema))
    ?? planned.find((p) => normaliseName(p.dbml.name) === normaliseName(name) && normaliseName(schemaKey(p.dbml.schema)) === normaliseName(schemaKey(schema)));
}

/** Whether a ref end's relation is "many" (`*`, `1..*`) rather than "one" (`1`, `0..1`). */
function isMany(relation: string): boolean {
  return relation === '*' || relation.endsWith('..*');
}

function isOptional(relation: string): boolean {
  return relation.startsWith('0');
}

function planRelationships(model: DbmlModel, lookup: TableLookup, ctx: Context): Relationship[] {
  const out: Relationship[] = [];
  const seen = new Map<string, Seen>();
  // compositeKey names used per from-table: its library entries, then this import's.
  const compositeKeys = new Map<string, Array<Pick<TableRelationship, 'compositeKey'>>>();
  const entriesOf = (p: PlannedTable): Array<Pick<TableRelationship, 'compositeKey'>> => {
    const key = normaliseName(p.name);
    if (!compositeKeys.has(key)) compositeKeys.set(key, [...(p.library?.relationships ?? [])]);
    return compositeKeys.get(key)!;
  };
  const dropReference = (what: string, why: string): void => {
    ctx.report.dropped.push({ kind: 'reference', what, item: what.replace(/^Reference /, ''), why });
  };

  for (const ref of model.refs) {
    const what = describeRef(ref.ends, ref.name);
    const ends = ref.ends.map((end) => resolveEnd(end, lookup)) as [ResolvedEnd | string, ResolvedEnd | string];
    const problem = ends.find((e): e is string => typeof e === 'string');
    if (problem) {
      dropReference(what, problem);
      continue;
    }
    const [a, b] = ends as [ResolvedEnd, ResolvedEnd];
    if (a.columns.length !== b.columns.length || a.columns.length === 0) {
      dropReference(what, 'its two ends name different numbers of columns.');
      continue;
    }

    const manyA = isMany(ref.ends[0].relation);
    const manyB = isMany(ref.ends[1].relation);
    let from = a;
    let to = b;
    let cardinality: Relationship['cardinality'];
    if (manyA !== manyB) {
      cardinality = 'many-to-one';
      if (manyB) [from, to] = [b, a];
    } else if (manyA) {
      cardinality = 'many-to-many';
      if (ref.declaredAt === 1) [from, to] = [b, a];
    } else {
      cardinality = 'one-to-one';
      // The column that declared the ref holds the key. Otherwise ERD Studio's
      // plain export wrote the FK end first (`from.col - to.col`), so keep it;
      // its rich export and DBML itself read the second end as the FK
      // (`users.id - user_infos.user_id`), whatever the keys say; in another
      // tool's file, the first end when only the second is its table's whole
      // key (`badge_id - badges.id`).
      const onlySecondIsKey = !isWholeKey(a) && isWholeKey(b);
      if (ref.declaredAt !== undefined) {
        if (ref.declaredAt === 1) [from, to] = [b, a];
      } else if (ctx.erdStudioPlainExport) {
        // Already FK first.
      } else if (ctx.erdStudioExport || !onlySecondIsKey) {
        [from, to] = [b, a];
      }
    }

    const role = normaliseRelationshipRole(ref.name ?? undefined);
    const rels: Relationship[] = from.columns.map((column, i) => ({
      fromModel: from.table.name,
      fromColumn: column,
      toModel: to.table.name,
      toColumn: to.columns[i],
      cardinality,
      ...(role ? { role } : {}),
    }));
    const keys = rels.map(linkKey);
    if (new Set(keys).size < keys.length) {
      dropReference(what, 'it joins the same columns more than once.');
      continue;
    }
    const composite = rels.length > 1 && rels.length <= MAX_COMPOSITE_PAIRS;
    if (composite) {
      // A composite is all or nothing (a group of fewer pairs is not one): it
      // takes the place of single references over some of its columns, and is
      // left out where another composite already joins one of them.
      const earlier = [...new Set(keys.map((k) => seen.get(k)).filter((s): s is Seen => s !== undefined))];
      if (earlier.some((s) => s.composite)) {
        dropReference(what, 'another composite reference already joins some of the same columns.');
        continue;
      }
      for (const s of earlier) {
        out.splice(out.indexOf(s.rel), 1);
        // It was counted as a link of its own; the composite now counts it.
        ctx.report.countedRefs--;
        if (s.required) ctx.report.requiredRefs--;
        dropReference(s.what, `${what.replace(/^Reference/, 'the composite reference')} joins the same columns, so it was imported as part of that one.`);
      }
      const entries = entriesOf(from.table);
      const compositeKey = nextCompositeKey(entries, to.table.name);
      entries.push({ compositeKey });
      for (const rel of rels) rel.compositeKey = compositeKey;
    } else if (rels.length > MAX_COMPOSITE_PAIRS) {
      ctx.report.notes.push(`${what} joins more than ${MAX_COMPOSITE_PAIRS} column pairs, so it was imported as ${rels.length} separate relationships.`);
    }

    // A single reference, or a pair of one too wide to be a composite, may repeat an earlier one.
    const repeated = composite ? 0 : keys.filter((k) => seen.has(k)).length;
    // The links this ref adds as the canvas counts them: a composite once, a
    // reference too wide to be one as each pair it adds (so the D18 note's
    // "required" and "the other" always add up to the relationships drawn).
    // A many-to-many (`<>`) has no foreign key, so nothing in it is required.
    const required = (columns: string[]): boolean => cardinality !== 'many-to-many' && isRequiredEnd({ table: from.table, columns });
    const addedLinks: string[][] = composite ? [from.columns] : from.columns.filter((_, i) => !seen.has(keys[i])).map((c) => [c]);
    rels.forEach((rel, i) => {
      if (seen.has(keys[i]) && !composite) return;
      seen.set(keys[i], { rel, what, composite, required: !composite && required([rel.fromColumn]) });
      out.push(rel);
    });
    if (repeated === rels.length) {
      dropReference(what, 'another reference already joins the same columns.');
      continue;
    }
    if (repeated > 0) dropReference(what, `another reference already joins ${repeated} of its column pairs; the rest were imported.`);
    if (isOptional(ref.ends[0].relation) || isOptional(ref.ends[1].relation)) ctx.report.optionalRefs++;
    ctx.report.countedRefs += addedLinks.length;
    ctx.report.requiredRefs += addedLinks.filter(required).length;
    const settings = [
      ref.onDelete ? `delete: ${ref.onDelete}` : '',
      ref.onUpdate ? `update: ${ref.onUpdate}` : '',
      ref.color ? `color: ${ref.color}` : '',
      ref.inactive ? 'inactive' : '',
    ].filter(Boolean).join(', ');
    if (settings) ctx.report.dropped.push({ kind: 'reference-settings', what: `${what} (${settings})`, item: settings, why: REF_SETTINGS_WHY });
  }
  return out;
}

/** Relationships as the canvas draws them: each composite (its column pairs share a `compositeKey`) once. */
export function countLinks(relationships: readonly Relationship[]): number {
  const composites = new Set<string>();
  let single = 0;
  for (const rel of relationships) {
    if (rel.compositeKey) composites.add(`${normaliseName(rel.fromModel)}\u0000${normaliseName(rel.compositeKey)}`);
    else single++;
  }
  return single + composites.size;
}

/** Each composite's members, by from-table and `compositeKey`. */
function compositeGroupsOf(relationships: readonly Relationship[]): Relationship[][] {
  const groups = new Map<string, Relationship[]>();
  for (const rel of relationships) {
    if (!rel.compositeKey) continue;
    const key = `${normaliseName(rel.fromModel)}\u0000${normaliseName(rel.compositeKey)}`;
    groups.set(key, [...(groups.get(key) ?? []), rel]);
  }
  return [...groups.values()];
}

/** `a.x – b.y`, in imported names. */
function describeLink(rel: Relationship): string {
  return `${rel.fromModel}.${rel.fromColumn} – ${rel.toModel}.${rel.toColumn}`;
}

/** `Reference a.(x, y) – b.(u, v)`, in imported names. */
function describeComposite(members: readonly Relationship[]): string {
  const columns = (pick: (r: Relationship) => string): string => members.map(pick).join(', ');
  return `Reference ${members[0].fromModel}.(${columns((r) => r.fromColumn)}) – ${members[0].toModel}.(${columns((r) => r.toColumn)})`;
}

/** A relationship planned, with the reference it came from. */
interface Seen {
  rel: Relationship;
  /** The reference, as the report names it. */
  what: string;
  /** It is one pair of a composite. */
  composite: boolean;
  /** A link of its own (not a composite's pair) counted required in the report. */
  required: boolean;
}

const REF_SETTINGS_WHY = 'ERD Studio does not record what a reference does on delete or update, its colour, or whether it is inactive. The relationships were imported.';

interface ResolvedEnd {
  table: PlannedTable;
  /** Imported column names. */
  columns: string[];
}

/** An end's table and columns as imported, or why it cannot be. */
function resolveEnd(end: DbmlRefEnd, lookup: TableLookup): ResolvedEnd | string {
  const table = lookup(end.schema, end.table);
  const label = end.schema ? `${end.schema}.${end.table}` : end.table;
  if (!table) return `${label} is not a table in the file.`;
  const columns: string[] = [];
  for (const column of end.columns) {
    const name = table.columns.get(column)
      ?? [...table.columns].find(([dbmlName]) => normaliseName(dbmlName) === normaliseName(column))?.[1];
    if (name === undefined) {
      return table.reused
        ? `${table.name} is already in your Table Library and has no column ${column}; the library's table is used as it is.`
        : `${label} has no column ${column}.`;
    }
    columns.push(name);
  }
  return { table, columns };
}

/**
 * Whether a foreign-key end is required in the source: each of its columns is
 * NOT NULL, or part of its table's primary key (which is never null). A
 * composite with one nullable column is not.
 */
function isRequiredEnd(end: ResolvedEnd): boolean {
  return end.columns.every((column) => {
    if (end.table.primaryKey.has(normaliseName(column))) return true;
    const field = end.table.dbml.fields.find((f) => end.table.columns.get(f.name) === column);
    return field !== undefined && (field.notNull || field.pk);
  });
}

/** Whether an end's columns are its table's whole primary key. */
function isWholeKey(end: ResolvedEnd): boolean {
  const pk = end.table.primaryKey;
  return pk.size > 0 && pk.size === end.columns.length && end.columns.every((c) => pk.has(normaliseName(c)));
}

function describeRef(ends: readonly [DbmlRefEnd, DbmlRefEnd], name: string | null): string {
  const end = (e: DbmlRefEnd): string => {
    const table = e.schema ? `${e.schema}.${e.table}` : e.table;
    return e.columns.length === 1 ? `${table}.${e.columns[0]}` : `${table}.(${e.columns.join(', ')})`;
  };
  return `Reference ${name ? `"${name}" ` : ''}${end(ends[0])} – ${end(ends[1])}`;
}

// ---------------------------------------------------------------------------
// Layout and sticky notes
// ---------------------------------------------------------------------------

const STICKY_GAP = 260;
const STICKY_ABOVE = 200;

function planViewConfig(model: DbmlModel, planned: readonly PlannedTable[], layout: DbmlImportLayout | undefined, ctx: Context): ViewConfig {
  const viewConfig: ViewConfig = {};
  const positions: Record<string, NodePosition> = {};
  const placed = layout?.positions ?? {};
  // Own entries only: a table may be called `constructor` or `toString`.
  const own = (name: string): { x: number; y: number } | undefined => (Object.hasOwn(placed, name) ? placed[name] : undefined);
  const anyCase = (name: string): { x: number; y: number } | undefined => {
    const key = Object.keys(placed).find((k) => normaliseName(k) === normaliseName(name));
    return key === undefined ? undefined : placed[key];
  };
  for (const p of planned) {
    // The name as the file writes it, then the name it is imported as, then either ignoring case. A table
    // named by its reference (another schema has its name) is placed by its `<schema>.<name>` line first,
    // as a diagram holding both writes it.
    const twin = p.table !== undefined && p.name !== p.dbml.name && p.name.includes('.');
    const at = (twin ? own(p.name) ?? own(dbmlTableLabel(p.dbml)) ?? anyCase(p.name) ?? anyCase(dbmlTableLabel(p.dbml)) : undefined)
      ?? own(p.dbml.name) ?? own(p.name) ?? anyCase(p.dbml.name) ?? anyCase(p.name);
    if (at && finite(at.x) && finite(at.y) && !Object.hasOwn(positions, p.name)) {
      positions[p.name] = { x: at.x, y: at.y };
      ctx.report.positioned++;
    } else {
      ctx.report.unpositioned++;
    }
  }
  if (Object.keys(positions).length > 0) viewConfig.positions = positions;

  const annotations = planAnnotations(model, planned, layout, positions, ctx);
  if (annotations.length > 0) viewConfig.annotations = annotations;
  return viewConfig;
}

function planAnnotations(
  model: DbmlModel,
  planned: readonly PlannedTable[],
  layout: DbmlImportLayout | undefined,
  positions: Record<string, NodePosition>,
  ctx: Context,
): Annotation[] {
  const placed = Object.values(positions);
  const originX = placed.length > 0 ? Math.min(...placed.map((p) => p.x)) : 0;
  const originY = (placed.length > 0 ? Math.min(...placed.map((p) => p.y)) : 0) - STICKY_ABOVE;
  const ids = new Set<string>();
  let unplaced = 0;
  return model.notes.map((note) => {
    const id = freeName(`dbml-${sanitiseDbmlColumnName(note.name)}`, ids);
    const stickies = layout?.stickies ?? [];
    const at = stickies.find((s) => s.id === note.name) ?? stickies.find((s) => normaliseName(s.id) === normaliseName(note.name));
    const annotation: Annotation = at && finite(at.x) && finite(at.y)
      ? { id, text: note.content, x: at.x, y: at.y }
      : { id, text: note.content, x: originX + STICKY_GAP * unplaced++, y: originY };
    if (at && finite(at.width) && at.width > 0) annotation.width = at.width;
    if (at && finite(at.height) && at.height > 0) annotation.height = at.height;
    const color = note.color ? stickyColourOfHex(note.color) : undefined;
    if (color) annotation.color = color;

    for (const [key, value] of Object.entries(note.properties)) {
      if (bareDbmlProperty(key) === DBML_RICH_NOTE_PROPERTIES.linkedTable) {
        const linked = findTableByLabel(planned, value);
        if (linked) annotation.linkedModel = linked.name;
        // ERD Studio's own note keeps a link to a table not in the diagram, as the
        // diagram had it (it draws once that table is added).
        else if (ctx.erdStudioExport && value.trim() !== '') annotation.linkedModel = value;
        else {
          ctx.report.dropped.push({
            kind: 'sticky-note',
            what: `Sticky note ${note.name}'s link to ${value}`,
            item: `${note.name}'s link to ${value}`,
            why: `${value} is not a table in the file.`,
          });
        }
      } else {
        ctx.report.dropped.push({
          kind: 'sticky-note',
          what: `Sticky note ${note.name}'s property ${key}`,
          item: `${key} on ${note.name}`,
          why: 'ERD Studio sticky notes have no custom properties.',
        });
      }
    }
    ctx.report.stickyNotes++;
    return annotation;
  });
}

/** The table a `linked_table` value names: `schema.name` or `name`, exact first, then ignoring case. */
function findTableByLabel(planned: readonly PlannedTable[], value: string): PlannedTable | undefined {
  const matches = (p: PlannedTable, same: (a: string, b: string) => boolean): boolean =>
    same(dbmlTableLabel(p.dbml), value) || same(p.dbml.name, value) || same(p.name, value);
  return planned.find((p) => matches(p, (a, b) => a === b)) ?? planned.find((p) => matches(p, (a, b) => normaliseName(a) === normaliseName(b)));
}

// ---------------------------------------------------------------------------
// The rest of the file
// ---------------------------------------------------------------------------

/** Report what the file holds beyond tables, refs and notes that is not kept. */
function reportFileExtras(model: DbmlModel, layer: string, ctx: Context): void {
  const { dropped } = ctx.report;
  // Sample rows (`Records`) are kept or reported by planSampleRows.
  for (const [key, value] of Object.entries(model.project?.properties ?? {})) {
    // The positions: read into the layout, not left out.
    if (key.toLowerCase() === DBML_DIAGRAM_PROPERTIES.layout) continue;
    dropped.push(key === 'database_type'
      ? { kind: 'database-type', what: `The database type (${value})`, item: value, why: 'ERD Studio does not record the database type.' }
      : { kind: 'project-setting', what: `Project setting ${key} (${value})`, item: key, why: 'ERD Studio diagrams have no project settings.' });
  }
  for (const group of model.tableGroups) {
    // ERD Studio's export writes the layer as a group; a group named after the chosen layer is that.
    if (normaliseName(group.name) === normaliseName(layer)) continue;
    dropped.push({
      kind: 'table-group',
      what: `Table group ${group.name} (${plural(group.tables.length, 'table')})`,
      item: group.name,
      why: 'ERD Studio has no table groups. The tables were imported.',
    });
  }
  if (model.dependencies > 0) {
    const what = plural(model.dependencies, 'dependency arrow');
    dropped.push({ kind: 'dependencies', what, item: what, why: 'ERD Studio draws relationships, not dependencies.' });
  }
  if (model.diagramViews > 0) {
    const what = plural(model.diagramViews, 'diagram view');
    dropped.push({ kind: 'diagram-views', what, item: what, why: 'Each ERD Studio diagram is one view.' });
  }
}

// ---------------------------------------------------------------------------
// The subject area file and the dry-run summary
// ---------------------------------------------------------------------------

/**
 * The subject area file's text, formatted as `createDomain` writes it: under
 * the v5 keys, or in the v6 naming (#182) for a project that writes it
 * (`TableLibraryService.writesTableNaming()`).
 */
export function serializeDbmlImportDocument(doc: DbmlImportSubjectAreaDocument, tableNaming = false): string {
  return serializeDraftSubjectAreaDocument(doc, tableNaming);
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function someOf(names: readonly string[], shown = 4): string {
  const head = names.slice(0, shown).join(', ');
  return names.length > shown ? `${head} and ${names.length - shown} more` : head;
}

/**
 * What a conversion says about itself (`ImportDbmlOrigin`, `DraftImportOrigin`):
 * the headline's `from`, its notes and skipped lines, its ledger (rendered
 * with the plan's own into the notes and the Not imported list), and a
 * `notice` the draft's banner carries (`3 tables could not be read; Show
 * details lists them`).
 */
export interface DbmlImportOriginDescription {
  from: string;
  notes?: readonly string[];
  skipped?: readonly string[];
  ledger?: readonly LedgerEntry[];
  notice?: string;
}

/** What {@link describeDbmlImportPlan} needs to know beyond the plan. */
export interface DescribeDbmlImportOptions {
  /** The layer as the user sees it (default: its id). */
  layerLabel?: string;
  /**
   * A project that stores DBML: where its relationships are written, as the
   * user sees the paths (`gold/relationships/gold.dbml`). Absent for a
   * YAML project, whose relationships go in the tables' own files. Either
   * way the layout goes in the diagram file (a DBML diagram's `erd_layout`).
   * `respelledSchemas`: new tables whose schema is written as the layer's
   * existing folder spells it (§1.2 One spelling), or, with `newFolder`, as
   * another table of the file spells the folder this import creates.
   */
  dbml?: { relationshipsFiles: readonly string[]; respelledSchemas?: ReadonlyArray<{ table: string; from: string; to: string; newFolder?: boolean }> };
  /**
   * The DBML is ERD Studio's conversion of another model (Import SQL DDL…,
   * Import Semantic Model…): `from` follows "Import N tables" in the
   * headline (`from 2 SQL files (PostgreSQL)`), the layout line does not
   * talk about a file's erd_layout, and the conversion's own `notes` and
   * `skipped` lines (counts by kind) are listed, the first few of each.
   */
  origin?: DbmlImportOriginDescription;
  /** The bundled example (Open an Example… in a folder): no note that its references are saved optional. */
  example?: boolean;
}

/** How many of a conversion's notes, and of its skipped lines, the dry run lists. */
const ORIGIN_NOTES_SHOWN = 3;
const ORIGIN_SKIPPED_SHOWN = 6;

/**
 * The dry-run summary the command shows before writing: what is created,
 * what is reused, where the relationships go, the layout, and what was
 * renamed or left out. Plain text, one point per line.
 */
export function describeDbmlImportPlan(plan: DbmlImportPlan, options: DescribeDbmlImportOptions = {}): string {
  const { report } = plan;
  const lines: string[] = [];
  const layer = options.layerLabel ?? plan.layer;
  const from = options.origin ? ` ${options.origin.from}` : '';
  lines.push(`Import ${plural(plan.modelNames.length, 'table')}${from} into a new diagram "${plan.subjectAreaName}" in the ${layer} layer.`);
  if (report.newTables.length > 0) lines.push(`• New: ${someOf(report.newTables)}.`);
  if (report.reusedTables.length > 0) {
    const differ = report.reusedTables.filter((r) => r.missingColumns.length > 0).length;
    lines.push(`• Already in your Table Library, used as they are: ${someOf(report.reusedTables.map((r) => withLayer(r.name, r.layer)))}.`
      + (differ > 0 ? ` ${plural(differ, 'of them has', 'of them have')} columns the file has and the library does not; those are not added.` : ''));
  }
  const keptOwn = inLibraryRenameLines(report.renamed);
  if (keptOwn.length > 0) {
    const more = keptOwn.length > 4 ? ` And ${keptOwn.length - 4} more.` : '';
    lines.push(`• Kept as ${keptOwn.length === 1 ? 'its own table' : 'their own tables'}, beside a same-named table in your project: ${keptOwn.slice(0, 4).join('; ')}.${more}`);
  }
  if (report.relationships > 0) {
    // A DBML project writes them to the library's relationships files, a YAML one to the tables' own files.
    const home = options.dbml
      ? (options.dbml.relationshipsFiles.length > 0 ? someOf(options.dbml.relationshipsFiles, 3) : 'the Table Library\'s relationships files')
      : 'the tables\' files';
    const where = report.relationshipsInLibrary > 0
      // "All saved in …" only when every one is: links the library already
      // stores are counted in `relationships` but not written.
      ? (report.relationshipsInLibrary === report.relationships
        ? ` saved in ${home}`
        : ` (${report.relationshipsInLibrary} saved in ${home})`)
      : '';
    const already = report.relationshipsAlreadyInLibrary > 0
      ? ` ${plural(report.relationshipsAlreadyInLibrary, 'is', 'are')} already in your Table Library and kept as it has them.`
      : '';
    lines.push(`• ${plural(report.relationships, 'relationship')}${where}.${already}`);
  }
  // One spelling per schema folder: a file's `Table Sales.x` joins the layer's `sales/` as `Table sales.x`.
  const respelled = new Map<string, { to: string; tables: string[]; newFolder: boolean }>();
  for (const r of options.dbml?.respelledSchemas ?? []) {
    const key = `${r.from}\u0000${r.to}`;
    respelled.set(key, { to: r.to, tables: [...(respelled.get(key)?.tables ?? []), r.table], newFolder: r.newFolder === true });
  }
  for (const [key, { to, tables, newFolder }] of respelled) {
    const why = newFolder ? 'as another table in this file spells it (one folder per schema)' : `as the layer's existing ${to}/ folder spells it`;
    lines.push(`• Schema ${key.split('\u0000')[0]} is written ${to}, ${why}: ${someOf(tables)}.`);
  }
  const layerSchema = layerSchemaNote(plan, options);
  if (layerSchema) lines.push(`• ${layerSchema}`);
  if (options.dbml) {
    // A DBML project writes every Ref as `>?` (D18): say so, with how many were required in the source.
    const optional = savedOptionalLine(plan, options);
    if (optional) lines.push(`• ${optional}`);
  } else if (report.optionalRefs > 0 && !report.erdStudioExport) {
    lines.push(`• ${plural(report.optionalRefs, 'reference is', 'references are')} optional (?). ERD Studio doesn't record that, so they are imported as plain relationships.`);
  }
  // Opening it lays it out and saves that layout, as for any new diagram: in a DBML project, in the diagram file's erd_layout.
  const laidOut = options.dbml
    ? 'the diagram is laid out automatically when it opens, and that layout is saved in the diagram file.'
    : 'the diagram is laid out automatically when it opens.';
  // erd_layout is named only when the file has one: a file from dbdiagram.io or a
  // conversion never does, and its author has never seen the key.
  if (!report.layoutRead) {
    lines.push(`• Layout: ${laidOut.replace(/^the /, 'The ')}`);
  } else if (report.positioned === 0) {
    lines.push(`• The file's erd_layout has no positions for these tables: ${laidOut}`);
  } else if (report.unpositioned > 0) {
    lines.push(`• Layout: ${report.positioned} of ${plan.modelNames.length} tables placed from the file's erd_layout; the rest are placed when it opens.`);
  } else {
    lines.push(`• Layout: every table placed from the file's erd_layout.`);
  }
  for (const problem of report.layoutProblems) lines.push(`• ${problem}.`);
  if (report.stickyNotes > 0) lines.push(`• ${plural(report.stickyNotes, 'sticky note')}.`);
  if (report.keptInMeta > 0) {
    // Plain words (onboarding story 06): where they are kept (`meta.dbml`) is the reference doc's
    // business, and no count (it mixes tables and columns, and read like a wrong table count).
    lines.push(`• ${keptInMetaNote(plan, options)}`);
  }
  const renames = renameEntries(report.renamed);
  if (renames.length > 0) {
    const more = renames.length > 4 ? ` and ${renames.length - 4} more` : '';
    lines.push(`• Renamed to names ERD Studio can use: ${renames.slice(0, 4).join(', ')}${more}.`);
  }
  for (const note of report.notes.slice(0, 3)) lines.push(`• ${note}`);
  if (report.notes.length > 3) lines.push(`• And ${plural(report.notes.length - 3, 'more note')}.`);
  const ledger = importLedgerOf(plan, options);
  const originNotes = [...(options.origin?.notes ?? []), ...ledgerNotes(withoutSavedOptional(ledger))];
  for (const note of originNotes.slice(0, ORIGIN_NOTES_SHOWN)) lines.push(`• ${note}`);
  if (originNotes.length > ORIGIN_NOTES_SHOWN) lines.push(`• And ${plural(originNotes.length - ORIGIN_NOTES_SHOWN, 'more note')}.`);
  const skipped = dedupeLines([...ledgerLeftOut(ledger), ...(options.origin?.skipped ?? [])]);
  if (skipped.length > 0) {
    lines.push('Not imported:');
    for (const item of skipped.slice(0, ORIGIN_SKIPPED_SHOWN)) lines.push(`• ${item}`);
    if (skipped.length > ORIGIN_SKIPPED_SHOWN) {
      lines.push(`• And ${plural(skipped.length - ORIGIN_SKIPPED_SHOWN, 'more line')}: ERD Studio: Show Logs lists every one.`);
    }
  }
  if (report.dropped.length > 0) {
    lines.push('Left out:');
    const groups = droppedGroups(report.dropped);
    for (const items of groups.slice(0, DROPPED_LINES)) {
      lines.push(items.length === 1 ? `• ${items[0].what}: ${items[0].why}` : `• ${droppedGroupLabel(items)}: ${items[0].why}`);
    }
    const rest = groups.slice(DROPPED_LINES).reduce((n, items) => n + items.length, 0);
    if (rest > 0) lines.push(`• And ${plural(rest, 'more thing')}.`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// The dry run's modal: a headline and a short detail, whatever the size
// ---------------------------------------------------------------------------

/** The modal's detail never runs longer than this many lines, however many tables (the draft's details drawer lists everything). */
export const IMPORT_MODAL_MAX_DETAIL_LINES = 10;
/** Schemas the modal names by count; the rest are summed. */
export const IMPORT_MODAL_SCHEMAS_SHOWN = 5;
/** Notes the modal quotes; the rest are counted. */
export const IMPORT_MODAL_NOTES_SHOWN = 2;

/** A table's schema as the review groups it: its qualifier, or none. */
export function importSchemaOf(table: Pick<SemanticTable, 'schema'>): string {
  return table.schema ?? '';
}

/** The new tables counted by schema, most first, then by name (`''`: no schema). */
export function importSchemaCounts(plan: DbmlImportPlan): Array<{ schema: string; tables: number }> {
  const counts = new Map<string, number>();
  for (const t of plan.newTables) counts.set(importSchemaOf(t), (counts.get(importSchemaOf(t)) ?? 0) + 1);
  return [...counts].map(([schema, tables]) => ({ schema, tables }))
    .sort((a, b) => b.tables - a.tables || a.schema.localeCompare(b.schema, 'en', { numeric: true }));
}

/** What the import says about the layout, as one sentence (no bullet). */
export function importLayoutSentence(plan: DbmlImportPlan, options: DescribeDbmlImportOptions = {}): string {
  const { report } = plan;
  const laidOut = options.dbml
    ? 'the diagram is laid out automatically when it opens, and that layout is saved in the diagram file.'
    : 'the diagram is laid out automatically when it opens.';
  if (!report.layoutRead) return `Layout: ${laidOut.replace(/^the /, 'The ')}`;
  if (report.positioned === 0) return `The file's erd_layout has no positions for these tables: ${laidOut}`;
  if (report.unpositioned > 0) {
    return `Layout: ${report.positioned} of ${plan.modelNames.length} tables placed from the file's erd_layout; the rest are placed when it opens.`;
  }
  return 'Layout: every table placed from the file\'s erd_layout.';
}

/**
 * Where the details ERD Studio has no field for go. A DBML file keeps its
 * indexes; a conversion (SQL scripts, a semantic model) leaves plain indexes
 * out (its own note says so), so this note does not claim them too.
 *
 * "So they are not lost" is said only when it is true of everything the
 * import shows: a DBML file (no conversion, whose own losses this note cannot
 * vouch for) whose ledger holds no loss. Otherwise the note says where the
 * details are kept and the Not imported list says what was not (Bug 9).
 */
function keptInMetaNote(plan: DbmlImportPlan, options: DescribeDbmlImportOptions): string {
  const what = options.origin ? 'Not null, defaults' : 'Not null, defaults, indexes';
  const notLost = !options.origin && !ledgerHasLosses(importLedgerOf(plan, options));
  return `${what} and other details ERD Studio has no field for are kept in the table files${notLost ? ', so they are not lost' : ''}.`;
}

/** The plan's own ledger and the conversion's, together (what the notes and Not imported render). */
export function importLedgerOf(plan: DbmlImportPlan, options: DescribeDbmlImportOptions = {}): LedgerEntry[] {
  return [...(plan.report.ledger ?? []), ...(options.origin?.ledger ?? [])];
}

/** Lines without repeats: the same text (case, spacing and a final full stop aside) once, where it first comes. */
export function dedupeLines(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of lines) {
    const key = line.toLowerCase().replace(/\s+/g, ' ').replace(/[.\s]+$/, '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(line);
  }
  return out;
}

/**
 * Everything the import has to say beyond the counts, most important first,
 * one sentence each: the file's layout lines that could not be read, values
 * ERD Studio keeps but does not recognise, the conversion's own notes,
 * schemas written in the layer's spelling, optional references, and that
 * details without a field are kept.
 */
export function importPlanNotes(plan: DbmlImportPlan, options: DescribeDbmlImportOptions = {}): string[] {
  const { report } = plan;
  const notes: string[] = [];
  for (const problem of report.layoutProblems) notes.push(`${problem}.`);
  notes.push(...report.notes);
  notes.push(...(options.origin?.notes ?? []));
  const respelled = new Map<string, { to: string; tables: string[]; newFolder: boolean }>();
  for (const r of options.dbml?.respelledSchemas ?? []) {
    const key = `${r.from}\u0000${r.to}`;
    respelled.set(key, { to: r.to, tables: [...(respelled.get(key)?.tables ?? []), r.table], newFolder: r.newFolder === true });
  }
  for (const [key, { to, tables, newFolder }] of respelled) {
    const why = newFolder ? 'as another table in this file spells it (one folder per schema)' : `as the layer's existing ${to}/ folder spells it`;
    notes.push(`Schema ${key.split('\u0000')[0]} is written ${to}, ${why}: ${someOf(tables)}.`);
  }
  const layerSchema = layerSchemaNote(plan, options);
  if (layerSchema) notes.push(layerSchema);
  if (options.dbml) {
    const optional = savedOptionalLine(plan, options);
    if (optional) notes.push(optional);
  } else if (report.optionalRefs > 0 && !report.erdStudioExport) {
    notes.push(`${plural(report.optionalRefs, 'reference is', 'references are')} optional (?). ERD Studio doesn't record that, so they are imported as plain relationships.`);
  }
  if (report.stickyNotes > 0) notes.push(`${plural(report.stickyNotes, 'sticky note')}.`);
  if (report.keptInMeta > 0) {
    notes.push(keptInMetaNote(plan, options));
  }
  notes.push(...ledgerNotes(withoutSavedOptional(importLedgerOf(plan, options))));
  return notes;
}

/**
 * The D18 note for a DBML project (every Ref is saved `>?`), counting the
 * relationships the source had required ({@link DbmlImportReport.requiredRefs}:
 * their foreign-key columns NOT NULL) — for a DBML file and a conversion
 * alike (SQL's `NOT NULL`, a semantic model's keys). Never for ERD Studio's
 * own export (its `>?` are its own) or the bundled example. '' when none was required.
 */
function savedOptionalLine(plan: DbmlImportPlan, options: DescribeDbmlImportOptions): string {
  const { report } = plan;
  if (!options.dbml || report.erdStudioExport || options.example) return '';
  return savedOptionalNote(report.requiredRefs, report.countedRefs);
}

/** The ledger without the D18 entry, which {@link savedOptionalLine} says in its own words. */
function withoutSavedOptional(entries: readonly LedgerEntry[]): LedgerEntry[] {
  return entries.filter((e) => e.cause !== 'savedOptional');
}

/**
 * In a DBML project a new table with no schema (DBML reads `Table public.x`
 * as none, so `public` too) is written in the layer's schema (its folder,
 * `<layer>/tables/<layer>/`): said once, with how many tables, so a source
 * schema never changes without a word. '' for a YAML project, the bundled
 * example, or when every new table names its schema.
 */
export function layerSchemaNote(plan: DbmlImportPlan, options: DescribeDbmlImportOptions = {}): string {
  if (!options.dbml || options.example) return '';
  const unqualified = plan.newTables.filter((t) => !t.schema).map((t) => t.name);
  if (unqualified.length === 0) return '';
  const all = unqualified.length === plan.newTables.length;
  const which = all
    ? (unqualified.length === 1 ? 'the table' : `all ${plural(unqualified.length, 'table')}`)
    : plural(unqualified.length, 'table');
  return `Tables with no schema or schema public are written in schema ${plan.layer}, the layer's name: ${which} (${someOf(unqualified, 3)}).`;
}

/** Where the relationships are saved, as the dry run says it (`saved in gold/relationships/gold.dbml`), or ''. */
function relationshipsHome(plan: DbmlImportPlan, options: DescribeDbmlImportOptions): string {
  const { report } = plan;
  const home = options.dbml
    ? (options.dbml.relationshipsFiles.length > 0 ? someOf(options.dbml.relationshipsFiles, 3) : 'the Table Library\'s relationships files')
    : 'the tables\' files';
  if (report.relationshipsInLibrary === 0) return '';
  return report.relationshipsInLibrary === report.relationships ? ` saved in ${home}` : ` (${report.relationshipsInLibrary} saved in ${home})`;
}

/**
 * Everything the import leaves out, one line each, never the same line
 * twice: what could not be read or was lost (the ledger: the conversion's
 * and the plan's own), the conversion's skipped lines, then the DBML
 * features it does not keep.
 */
export function importLeftOut(plan: DbmlImportPlan, options: DescribeDbmlImportOptions = {}): string[] {
  const ledger = ledgerLeftOut(importLedgerOf(plan, options));
  const skipped = options.origin?.skipped ?? [];
  const dropped = droppedGroups(plan.report.dropped).map((items) =>
    items.length === 1 ? `${items[0].what}: ${items[0].why}` : `${droppedGroupLabel(items)}: ${items[0].why}`);
  return dedupeLines([...ledger, ...skipped, ...dropped].map((line) => line.replace(/[.]$/, '')));
}

/**
 * The dry run's modal, for any size of import: a headline (what, how many
 * tables and relationships, from what, as which diagram in which layer) and
 * at most {@link IMPORT_MODAL_MAX_DETAIL_LINES} short lines — the new tables
 * counted by schema (the first {@link IMPORT_MODAL_SCHEMAS_SHOWN}, the rest
 * summed), what the Table Library already has or gains, where the
 * relationships go, renames and what is left out as counts with one example,
 * the first {@link IMPORT_MODAL_NOTES_SHOWN} notes and how many more, and the
 * layout. Never a list of tables: the draft's details drawer shows every one.
 * Since Draft-first this modal is only the fallback for a host with no draft preview.
 */
export function summariseDbmlImportPlan(plan: DbmlImportPlan, options: DescribeDbmlImportOptions = {}): { headline: string; detail: string[] } {
  const { report } = plan;
  const layer = options.layerLabel ?? plan.layer;
  const from = options.origin ? ` ${options.origin.from}` : '';
  const relationships = report.relationships > 0 ? ` and ${plural(report.relationships, 'relationship')}` : '';
  const headline = `Import ${plural(plan.modelNames.length, 'table')}${relationships}${from} into a new diagram "${plan.subjectAreaName}" in the ${layer} layer.`;
  const detail: string[] = [];

  // The new tables, counted by schema.
  const schemas = importSchemaCounts(plan);
  if (schemas.length === 1) {
    const only = schemas[0];
    detail.push(`• ${plural(only.tables, 'new table')}${only.schema ? ` in schema ${only.schema}` : ''}.`);
  } else if (schemas.length > 1) {
    const shown = schemas.slice(0, IMPORT_MODAL_SCHEMAS_SHOWN).map((s) => `${s.schema || 'no schema'} ${s.tables}`);
    const rest = schemas.slice(IMPORT_MODAL_SCHEMAS_SHOWN);
    const restTables = rest.reduce((n, s) => n + s.tables, 0);
    const tail = rest.length > 0 ? `, and ${plural(rest.length, 'more schema')} (${plural(restTables, 'table')})` : '';
    detail.push(`• ${plural(plan.newTables.length, 'new table')} by schema: ${shown.join(', ')}${tail}.`);
  }

  // The Table Library: reused as they are, and those that gain relationships.
  const library: string[] = [];
  if (report.reusedTables.length > 0) {
    const differ = report.reusedTables.filter((r) => r.missingColumns.length > 0).length;
    const layers = [...new Set(report.reusedTables.map((r) => r.layer?.label).filter((l): l is string => !!l))];
    const from = layers.length > 0 ? ` (from the ${layers.join(', ')} ${layers.length === 1 ? 'layer' : 'layers'})` : '';
    library.push(`${plural(report.reusedTables.length, 'table')} already in your Table Library${from}, used as ${report.reusedTables.length === 1 ? 'it is' : 'they are'}`
      + (differ > 0 ? ` (${plural(differ, 'has', 'have')} columns the import does not add)` : ''));
  }
  const keptOwn = inLibraryRenames(report.renamed);
  if (keptOwn.length > 0) {
    library.push(`${plural(keptOwn.length, 'table')} kept as ${keptOwn.length === 1 ? 'its own' : 'their own'} beside a same-named table with other columns: ${someOf(keptOwn.map((r) => `${r.from} → ${r.to}`), 2)}`);
  }
  const changed = plan.changedLibraryTables.length;
  if (changed > 0) library.push(`${plural(changed, 'library table gains', 'library tables gain')} relationships`);
  if (library.length > 0) detail.push(`• ${library.join('; ')}.`);

  if (report.relationships > 0) {
    const already = report.relationshipsAlreadyInLibrary > 0
      ? ` ${plural(report.relationshipsAlreadyInLibrary, 'is', 'are')} already in your Table Library and kept as it has them.`
      : '';
    detail.push(`• ${plural(report.relationships, 'relationship')}${relationshipsHome(plan, options)}.${already}`);
  }

  const renames = renameEntries(report.renamed);
  if (renames.length > 0) {
    detail.push(`• Renamed to names ERD Studio can use: ${renames[0]}${renames.length > 1 ? ` and ${renames.length - 1} more` : ''}.`);
  }

  const leftOut = importLeftOut(plan, options);
  if (leftOut.length > 0) {
    detail.push(`• Not imported: ${leftOut[0]}${leftOut.length > 1 ? `; and ${leftOut.length - 1} more` : ''}.`);
  }

  const notes = importPlanNotes(plan, options);
  for (const note of notes.slice(0, IMPORT_MODAL_NOTES_SHOWN)) detail.push(`• ${note}`);
  if (notes.length > IMPORT_MODAL_NOTES_SHOWN) detail.push(`• And ${plural(notes.length - IMPORT_MODAL_NOTES_SHOWN, 'more note')}.`);

  detail.push(`• ${importLayoutSentence(plan, options)}`);
  return { headline, detail: detail.slice(0, IMPORT_MODAL_MAX_DETAIL_LINES) };
}

/** The renames a same-named library table caused (#269): the file's table kept as its own. */
export function inLibraryRenames(renamed: readonly DbmlImportRename[]): DbmlImportRename[] {
  return renamed.filter((r) => r.kind === 'table' && r.reason === 'in-library');
}

/** `customer (Reports layer)`, or the bare name for a table with no layer of its own. */
function withLayer(name: string, layer: { label: string } | undefined): string {
  return layer ? `${name} (${layer.label} layer)` : name;
}

/** One line per table kept as its own: `customer → warehouse_customer: the project's customer (Reports layer) has other columns`. */
export function inLibraryRenameLines(renamed: readonly DbmlImportRename[]): string[] {
  return inLibraryRenames(renamed).map((r) =>
    `${r.from} → ${r.to}: the project's ${withLayer(r.inLibrary?.name ?? r.from, r.inLibrary?.layer)} has other columns`);
}

/** The step-by-step flow's question when a same-named table was kept as its own (#269): `null` when there is none. */
export interface SameNameQuestion {
  placeHolder: string;
  separate: { label: string; detail: string };
  reuse: { label: string; detail: string };
}

/**
 * The question, from the plan made with `sameName: 'auto'` and the one made
 * with `'reuse'` (what the second choice would leave out, counted).
 */
export function sameNameQuestion(auto: DbmlImportPlan, reuse: DbmlImportPlan): SameNameQuestion | null {
  const kept = inLibraryRenames(auto.report.renamed);
  if (kept.length === 0) return null;
  const one = kept.length === 1;
  const names = (list: readonly string[]): string => someOf(list, 3);
  const keptFrom = new Set(kept.map((r) => normaliseName(r.inLibrary?.name ?? r.from)));
  const switched = reuse.report.reusedTables.filter((r) => keptFrom.has(normaliseName(r.name)));
  const lostColumns = switched.reduce((n, r) => n + r.missingColumns.length, 0);
  const shownColumns = switched.reduce((n, r) => n + (r.extraColumns?.length ?? 0), 0);
  const lostRelationships = Math.max(0, auto.report.relationships - reuse.report.relationships);
  const lost = [
    ...(lostColumns > 0 ? [plural(lostColumns, 'column')] : []),
    ...(lostRelationships > 0 ? [plural(lostRelationships, 'relationship')] : []),
  ];
  const lostSentence = lost.length > 0
    ? `${lost.join(' and ')} from the file ${lostColumns + lostRelationships === 1 ? 'is' : 'are'} not imported.`
    : '';
  const shownSentence = shownColumns > 0
    ? `The diagram shows ${plural(shownColumns, 'column')} the file does not have.`
    : '';
  const layers = [...new Set(kept.map((r) => r.inLibrary?.layer?.label).filter((l): l is string => !!l))];
  const where = layers.length === 1 ? ` (${layers[0]} layer)` : layers.length > 1 ? ` (${layers.join(', ')} layers)` : '';
  return {
    placeHolder: one
      ? `${kept[0].from} is already in your project${where} with other columns. Import the file's table as its own, or use the project's?`
      : `${kept.length} tables are already in your project${where} with other columns: ${names(kept.map((r) => r.from))}. Import the file's tables as their own, or use the project's?`,
    separate: {
      label: one ? 'Keep it as its own table' : 'Keep them as their own tables',
      detail: `Imported as ${names(kept.map((r) => r.to))}, so the diagram shows what the file says. The project's ${one ? 'table is' : 'tables are'} not changed.`,
    },
    reuse: {
      label: one ? "Use the project's table as it is" : "Use the project's tables as they are",
      detail: [lostSentence, shownSentence].filter(Boolean).join(' ') || 'The project\'s table is used for this diagram.',
    },
  };
}

/** Renames as the summary names them: a column renamed the same way in several tables once. */
export function renameEntries(renamed: readonly DbmlImportRename[]): string[] {
  const columns = new Map<string, DbmlImportRename[]>();
  for (const r of renamed) {
    if (r.kind !== 'column') continue;
    const key = `${r.from}\u0000${r.to}`;
    columns.set(key, [...(columns.get(key) ?? []), r]);
  }
  const out: string[] = [];
  const shown = new Set<string>();
  for (const r of renamed) {
    // A table kept as its own beside a same-named library table is said apart ({@link inLibraryRenameLines}).
    if (r.reason === 'in-library') continue;
    if (r.kind === 'table') {
      out.push(`${r.from} → ${r.to}`);
      continue;
    }
    const key = `${r.from}\u0000${r.to}`;
    if (shown.has(key)) continue;
    shown.add(key);
    const same = columns.get(key)!;
    out.push(same.length > 1 ? `${r.from} → ${r.to} (in ${plural(same.length, 'table')})` : `${r.table}.${r.from} → ${r.to}`);
  }
  return out;
}

/** How many lines the summary gives what was left out; the rest are counted. */
const DROPPED_LINES = 8;

/** The order the summary lists what was left out in: the file's own settings, then references, then sticky notes. */
const DROPPED_ORDER: readonly DbmlImportDroppedKind[] = [
  'table-group', 'database-type', 'project-setting', 'records', 'enum', 'dependencies', 'diagram-views',
  'reference', 'reference-settings', 'sticky-note',
];

/** What was left out, one group per kind and reason, in {@link DROPPED_ORDER} and then file order. */
export function droppedGroups(dropped: readonly DbmlImportDropped[]): DbmlImportDropped[][] {
  const groups = new Map<string, DbmlImportDropped[]>();
  const rank = (d: DbmlImportDropped): number => {
    const at = DROPPED_ORDER.indexOf(d.kind);
    return at === -1 ? DROPPED_ORDER.length : at;
  };
  for (const d of [...dropped].sort((a, b) => rank(a) - rank(b))) {
    const key = `${d.kind}\u0000${d.why}`;
    groups.set(key, [...(groups.get(key) ?? []), d]);
  }
  return [...groups.values()];
}

/** One line's name for several things of one kind: `2 table groups (a, b)`. */
export function droppedGroupLabel(items: readonly DbmlImportDropped[]): string {
  const n = items.length;
  const examples = someOf([...new Set(items.map((d) => d.item))], 3);
  switch (items[0].kind) {
    case 'reference-settings': return `Settings on ${n} references (${examples})`;
    case 'records': return `Sample data for ${n} tables (${examples})`;
    case 'table-group': return `${plural(n, 'table group')} (${examples})`;
    case 'project-setting': return `${plural(n, 'project setting')} (${examples})`;
    case 'enum': return `${plural(n, 'enum')} (${examples})`;
    case 'reference': return `${plural(n, 'reference')} (${examples})`;
    case 'sticky-note': return `${plural(n, 'sticky note setting')} (${examples})`;
    default: return `${plural(n, 'thing')} (${examples})`;
  }
}
