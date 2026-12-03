/**
 * The table-file writer (§2.2, §4.5 and §4.5.x of the native DBML storage
 * spec): a new `.dbml` table file from a {@link SemanticTable}, and an edit
 * of an existing one that splices only the nodes whose values change.
 *
 * The edit diffs at the level of the table as the reader reads it (so a
 * value is compared by what it reads as, never by its spelling, and a no-op
 * edit changes nothing) and writes at the level of parser nodes: a setting's
 * value span, a column's line, an attribute list. Everything else in the
 * file — comments, settings ERD Studio does not model, `Enum`s, other
 * index lines, an 11.0 unquoted value nobody asked to change — stays byte
 * for byte. A file the reader cannot read, or reads with a line that must
 * move first, is refused, never rewritten.
 *
 * A property set by a `Metadata Table` / `Metadata Column` block in the
 * same file (D25) is edited in that block, where it takes effect.
 *
 * Context fields (`settings.ts` holds the rules the reader shares): a new
 * file writes each field as one bare setting (`purpose: '…'`, `owner: '…'`),
 * `meta_<key>` for a `meta` key that is reserved or names a built-in kept
 * elsewhere, and one `meta_json` for values that are not text. An edit
 * changes a field in the spelling it was read from (`rationale_purpose`
 * stays `rationale_purpose`), a clear removes every spelling of that field's
 * home, and a field new to the file gets the new file's spelling.
 */

import type { ColumnDef, Meta, Rationale, SampleData, SemanticTable } from '../types/semantic.js';
import {
  DBML_RICH_COLUMN_PROPERTIES,
  DBML_RICH_META_JSON_PROPERTY,
  DBML_RICH_PLACEHOLDER_COLUMN,
  DBML_RICH_PLACEHOLDER_PROPERTY,
  DBML_RICH_TABLE_PROPERTIES,
  DBML_STORAGE_PLACEHOLDER_NOTE,
  bareDbmlProperty,
} from '../dbmlRichProperties.js';
import { dbmlColumnType, dbmlName, dbmlNoteText, dbmlString } from '../dbmlText.js';
import { renderRecordsBlock } from '../sampleRows.js';
import { DBML_IMPORT_META_KEY, RATIONALE_FIELD_KEYS, rationaleKeyToFieldKey, type FieldScope } from '../fields.js';
import { readMeta } from '../meta.js';
import { isLibraryFolderName } from '../storage.js';
import { DbmlEditRefused } from './errors.js';
import { parserStoppedMessage } from './diagnosticText.js';
import type { DbmlParserModule } from './parserModule.js';
import {
  PINNED_PARSER,
  attributeName,
  compileOne,
  elementType,
  lineAt,
  lineStartOf,
  plainNames,
  stripBom,
  topLevel,
  type AstNode,
} from './parser.js';
import {
  NATIVE_COLUMN_SETTINGS,
  dbmlMetaOf,
  nativeColumnSettingText,
  nativeDefaultValueText,
  splitNativeColumnSettings,
  withoutDbmlKeys,
} from './nativeColumnSettings.js';
import { readTableFile, type TableFieldSettings } from './readTable.js';
import {
  expectedSampleRows,
  planRecordsSplices,
  recordsBlocksOf,
  recordsCellsOf,
  recordsOutOfStepMessage,
  recordsUnreadableRefusal,
  type RecordsCells,
  type RecordsPlan,
} from './records.js';
import {
  columnNodesOf,
  effectiveSetter,
  effectiveTypedSetter,
  fieldOfSetting,
  leafName,
  metaPlacement,
  metaSettingNames,
  metadataBlocksOf,
  nameLeaves,
  ownMetaSettingName,
  ownMetaSpelling,
  rationaleSettingNames,
  settersOf,
  type FieldSettings,
  type MetadataBlock,
  type Setter,
} from './settings.js';
import {
  applyTextEdits,
  attachedStart,
  closeCutGaps,
  cutEdit,
  eolOf,
  indentAt,
  nextLineStart,
  refuseOverlaps,
  renderListPlan,
  sliceWithEdits,
  startsItsLine,
  type ListPlan,
  type TextEdit,
} from './splice.js';

// ---------------------------------------------------------------------------
// Shared rules
// ---------------------------------------------------------------------------

/** A rationale-home field's setting as a new file writes it: bare (`open_questions: '…'`). */
function rationaleSetting(key: keyof Rationale, value: string): string {
  return `${rationaleKeyToFieldKey(key)}: ${dbmlString(value)}`;
}

/**
 * A meta map as settings, in its own key order (`metaPlacement`): a bare
 * `<key>: '…'` for text under a key a team field may have, `meta_<key>` for
 * text under another identifier (a reserved name, a built-in kept elsewhere),
 * and the rest in one `meta_json` where its first entry is. The reader takes
 * the entries in the order the settings come, so a text entry between two
 * that need `meta_json` goes into it too: the map reads back in its key order
 * (the order the canvas and the exports show).
 */
function metaSettings(meta: Meta | undefined, scope: FieldScope): string[] {
  const settings: string[] = [];
  const placed = metaPlacement(meta, scope);
  const json: Record<string, unknown> = {};
  const lastJson = placed.map((p) => p.spelling).lastIndexOf('json');
  placed.forEach(({ key, value, spelling }, i) => {
    if (spelling === 'json') {
      Object.defineProperty(json, key, { value, enumerable: true, writable: true, configurable: true });
      if (i === lastJson) settings.push(`${DBML_RICH_META_JSON_PROPERTY}: ${dbmlString(JSON.stringify(json))}`);
    } else {
      settings.push(`${ownMetaSettingName(key, spelling)}: ${dbmlString(value as string)}`);
    }
  });
  return settings;
}

/** Text that reads back as `undefined` (the reader drops an empty value) is no value. */
function present(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value;
}

/** A description as the reader reads it back: the note text, or none when empty. */
function noteValue(value: string | undefined): string | undefined {
  return present(dbmlNoteText(value ?? ''));
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (a && b && typeof a === 'object' && typeof b === 'object') {
    const ak = Object.keys(a as object);
    const bk = Object.keys(b as object);
    return ak.length === bk.length && ak.every((k) => Object.prototype.hasOwnProperty.call(b, k)
      && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

/**
 * The table's settings, in the order a new file writes them (the schema is
 * the Table's qualifier, never a setting): `role`, `grain`, `alias`, the
 * rationale-home fields bare in `RATIONALE_FIELD_KEYS` order, then meta.
 */
function tableSettings(table: SemanticTable): string[] {
  const settings: string[] = [];
  if (present(table.modelRole)) settings.push(`${DBML_RICH_TABLE_PROPERTIES.role}: ${dbmlString(table.modelRole!)}`);
  if (present(table.grain)) settings.push(`${DBML_RICH_TABLE_PROPERTIES.grain}: ${dbmlString(table.grain!)}`);
  if (present(table.alias)) settings.push(`${DBML_RICH_TABLE_PROPERTIES.alias}: ${dbmlString(table.alias!)}`);
  for (const key of RATIONALE_FIELD_KEYS) {
    const value = present(table.rationale?.[key]);
    if (value !== undefined) settings.push(rationaleSetting(key, value));
  }
  settings.push(...metaSettings(table.meta, 'table'));
  return settings;
}

/**
 * A column's settings, in the order a new file writes them (the canonical
 * order, {@link COLUMN_KEY_ORDER}): `pk`, DBML's own (`not null`, `unique`,
 * `increment`, `default`: what `meta.dbml` holds of them), then ERD
 * Studio's properties (`natural_key`, `scd_type`, `additive_type`,
 * `foreign_key`), then the column's fields (the rest of meta), then the
 * `note` last, so a long note never hides the short flags.
 */
function columnSettings(column: ColumnDef, isPk: boolean): string[] {
  const settings: string[] = [];
  if (isPk) settings.push('pk');
  const native = splitNativeColumnSettings(column.meta);
  settings.push(...native.settings);
  if (column.isNaturalKey) settings.push(`${DBML_RICH_COLUMN_PROPERTIES.naturalKey}: 'true'`);
  if (column.scdType !== undefined && column.scdType !== null) settings.push(`${DBML_RICH_COLUMN_PROPERTIES.scdType}: ${dbmlString(String(column.scdType))}`);
  if (column.additiveType) settings.push(`${DBML_RICH_COLUMN_PROPERTIES.additiveType}: ${dbmlString(column.additiveType)}`);
  if (column.isForeignKey) settings.push(`${DBML_RICH_COLUMN_PROPERTIES.foreignKey}: 'true'`);
  settings.push(...metaSettings(native.meta, 'column'));
  const note = noteValue(column.description);
  if (note !== undefined) settings.push(`note: ${dbmlString(note)}`);
  return settings;
}

function bracket(settings: readonly string[]): string {
  return settings.length > 0 ? ` [${settings.join(', ')}]` : '';
}

function columnLine(column: ColumnDef, isPk: boolean): string {
  return `${dbmlName(column.name)} ${dbmlColumnType(column.dataType ?? '')}${bracket(columnSettings(column, isPk))}`;
}

const PLACEHOLDER_LINE = `${DBML_RICH_PLACEHOLDER_COLUMN} unknown [${DBML_RICH_PLACEHOLDER_PROPERTY}: 'true', note: ${dbmlString(DBML_STORAGE_PLACEHOLDER_NOTE)}]`;

/**
 * A new table file (§2.2 layout, §1.2 of the 2.0 tree design): one Table
 * declared `Table <schema>.<name>` (each part as DBML writes a name), its
 * schema being `table.schema`, which it needs (it is the table's folder):
 * without one this throws. Settings inline when there is one and one per
 * line otherwise, the `Note` first in the body followed by a blank line,
 * one column per line, an `indexes` block only for a composite primary key,
 * two-space indents and `\n` line endings. A table with no columns gets the
 * placeholder column DBML needs. Relationships are not written: they live
 * in relationships files. The host runs the result through `formatDbml`,
 * which aligns the columns and wraps long settings lists.
 *
 * Sample rows (D37) are written only when `options.sampleData` gives them,
 * never from a sidecar the table carries: a nested `records` block after
 * the columns and any `indexes`, after a blank line, with an explicit list
 * of the columns the table has (a value for any other column is dropped),
 * written by `renderRecordsBlock` (an enum reference as text, the lead
 * column chosen so no later row starts with a sign). No block for no row
 * or no listed column.
 */
export function renderNewTableDbml(table: SemanticTable, options: RenderNewTableDbmlOptions = {}): string {
  const schema = table.schema;
  if (typeof schema !== 'string' || !isLibraryFolderName(schema)) {
    throw new Error('renderNewTableDbml: a DBML table needs a schema');
  }
  const header = `Table ${dbmlName(schema)}.${dbmlName(table.name)}`;
  const lines: string[] = [];
  const settings = tableSettings(table);
  if (settings.length <= 1) {
    lines.push(`${header}${bracket(settings)} {`);
  } else {
    lines.push(`${header} [`, ...settings.map((s, i) => `  ${s}${i < settings.length - 1 ? ',' : ''}`), '] {');
  }
  const description = noteValue(table.description);
  if (description !== undefined) lines.push(`  Note: ${dbmlString(description)}`, '');
  const columns = table.columns ?? [];
  if (columns.length === 0) lines.push(`  ${PLACEHOLDER_LINE}`);
  const pks = columns.filter((c) => c.isPrimaryKey);
  for (const column of columns) lines.push(`  ${columnLine(column, pks.length === 1 && column.isPrimaryKey === true)}`);
  if (pks.length > 1) lines.push('  indexes {', `    (${pks.map((c) => dbmlName(c.name)).join(', ')}) [pk]`, '  }');
  const block = options.sampleData ? newTableRecordsBlock(columns.map((c) => c.name), options.sampleData) : '';
  if (block) lines.push('', block);
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

/** Options for {@link renderNewTableDbml}. */
export interface RenderNewTableDbmlOptions {
  /** The new table's sample rows (Import DBML keeps a file's): written as its nested `records` block. */
  sampleData?: SampleData;
}

/** The `records` block of a new table: the rows' values for the columns the table has, in the rows' column order. */
function newTableRecordsBlock(tableColumns: readonly string[], data: SampleData): string {
  const has = new Set(tableColumns);
  const keep = data.columns.map((name, i) => (has.has(name) && data.columns.indexOf(name) === i ? i : -1)).filter((i) => i >= 0);
  if (keep.length === 0) return '';
  return renderRecordsBlock(keep.map((i) => data.columns[i]), data.rows.map((row) => keep.map((i) => row[i] ?? null)), '  ', '\n').text;
}

// ---------------------------------------------------------------------------
// The edit
// ---------------------------------------------------------------------------

/** A Metadata block in another file that sets a property of this table (D25): the edit refuses to change that property. */
export interface ForeignDbmlMetadata {
  /** The file holding the block, as the caller names it. */
  file: string;
  line: number;
  /** The column the block targets, or undefined for `Metadata Table`. */
  column?: string;
  /** The property it sets, as written (`grain`, `note`, `erd_role`, …). */
  property: string;
}

/** Options for {@link editTableDbml}. */
export interface EditTableDbmlOptions {
  /**
   * The edit renames the table: `desired.name` is spliced into the Table
   * name. Without it, a name that differs from the declared one only in case
   * keeps the declared spelling, and any other difference is refused.
   */
  rename?: boolean;
  /** The file, as messages name it (default `<stem>.dbml`). */
  file?: string;
  /** The file's stem now (before a rename). Default: the declared name. */
  fileStem?: string;
  /**
   * The file's schema folder as listed (`S` of `<layer>/tables/<S>/`), read
   * as the schema of an unqualified Table (`parseTableDbml`), so `desired`
   * compares with the schema the host read.
   */
  schemaFolder?: string;
  /**
   * The edit moves the table to `desired.schema`: the Table's qualifier is
   * replaced (an unqualified name gains one), and so is every Metadata
   * block's in the file. Without it, a schema that differs from the one the
   * file reads as is refused: a DBML table's schema is its folder.
   */
  requalify?: boolean;
  /** Metadata blocks in other files that target this table (D25). */
  foreignMetadata?: readonly ForeignDbmlMetadata[];
  /** The DBML parser; the pinned one unless a test passes another. */
  parser?: DbmlParserModule;
}

/** ERD Studio's typed table settings, in the order a new file writes them. */
const TABLE_KEY_ORDER: readonly string[] = [
  DBML_RICH_TABLE_PROPERTIES.role, DBML_RICH_TABLE_PROPERTIES.grain, DBML_RICH_TABLE_PROPERTIES.alias,
];
/**
 * The canonical column settings order (W2): `pk`, DBML's own settings, ERD
 * Studio's properties, then the column's fields ({@link META_ORDER}), then
 * `note` last ({@link NOTE_ORDER}). A setting the edit adds goes after the
 * last setting of the list that sorts at or before it, so a list in this
 * order stays in it, and a `note` that was last stays last.
 */
const COLUMN_KEY_ORDER: readonly string[] = [
  'pk', 'primary key', 'not null', 'null', 'unique', 'increment', 'default',
  DBML_RICH_COLUMN_PROPERTIES.naturalKey, DBML_RICH_COLUMN_PROPERTIES.scdType,
  DBML_RICH_COLUMN_PROPERTIES.additiveType, DBML_RICH_COLUMN_PROPERTIES.foreignKey,
];

/**
 * The field band: after ERD Studio's typed settings and before `note`. A
 * table's rationale-home fields sort in `RATIONALE_FIELD_KEYS` order from
 * {@link RATIONALE_ORDER}; every `meta` spelling (bare, `meta_<key>`,
 * `rationale_<key>`) sorts at {@link META_ORDER}, a new `meta_json` just
 * after, so a new entry goes after the meta already there and the map reads
 * back in the order it had.
 */
const RATIONALE_ORDER = 100;
const META_ORDER = 1000;
const META_JSON_ORDER = 1001;
/** Where a setting no rule places sorts (DBML's own, a name ERD Studio does not read). */
const OTHER_ORDER = 999;
/** Where `note` sorts: after everything else. */
const NOTE_ORDER = 2000;

/** Where a typed setting (or `note`) the edit adds sorts. */
function keyOrder(order: readonly string[], key: string): number {
  const at = order.indexOf(key);
  if (at >= 0) return at;
  if (key === 'note') return NOTE_ORDER;
  return OTHER_ORDER;
}

/** Where a rationale-home field sorts. */
function rationaleOrder(key: keyof Rationale): number {
  return RATIONALE_ORDER + RATIONALE_FIELD_KEYS.indexOf(key);
}

/**
 * Where an existing setting sorts when a new one is placed among them: a
 * typed setting or `note` as {@link keyOrder}; a field's spelling in the
 * field band, every `meta` spelling (`meta_json` too) as one.
 */
function existingKeyOrder(order: readonly string[], rawName: string, scope: FieldScope): number {
  const name = rawName.toLowerCase();
  const typed = keyOrder(order, bareDbmlProperty(name));
  if (typed !== OTHER_ORDER) return typed;
  const field = fieldOfSetting(name, scope);
  if (field?.home === 'rationale') return rationaleOrder(field.key);
  return field ? META_ORDER : OTHER_ORDER;
}

/** The value node of a body `Note: …` / `Note { … }` element. */
function noteElementValue(node: AstNode): AstNode | undefined {
  const body = node.body;
  if (body?.kind === '<function-application>') return body;
  if (body?.kind === '<block-expression>' && Array.isArray(body.body)) {
    return (body.body as AstNode[]).find((n) => n?.kind === '<function-application>');
  }
  return undefined;
}

/** Whether an attribute is a primary-key flag. */
function isPkAttribute(attribute: AstNode): boolean {
  const name = attributeName(attribute);
  return name === 'pk' || name === 'primary key';
}

/** An `indexes` line: its node, the columns it names, and whether it is the primary key. */
interface IndexLine {
  node: AstNode;
  block: AstNode;
  /** The column-name leaves (`a` or the elements of `(a, b)`); empty for an expression index. */
  columns: AstNode[];
  pk: boolean;
}

function indexLinesOf(tableNode: AstNode): { blocks: AstNode[]; lines: IndexLine[] } {
  const body: AstNode[] = Array.isArray(tableNode.body?.body) ? tableNode.body.body : [];
  const blocks = body.filter((n) => elementType(n)?.toLowerCase() === 'indexes');
  const lines: IndexLine[] = [];
  for (const block of blocks) {
    for (const node of Array.isArray(block.body?.body) ? (block.body.body as AstNode[]) : []) {
      if (node?.kind !== '<function-application>') continue;
      const callee = node.callee;
      const columns: AstNode[] = [];
      if (callee?.kind === '<tuple-expression>') {
        for (const element of Array.isArray(callee.elementList) ? callee.elementList : []) {
          if (element?.kind === '<primary-expression>' && element.expression?.kind === '<variable>') columns.push(element);
        }
      } else if (callee?.kind === '<primary-expression>' && callee.expression?.kind === '<variable>') {
        columns.push(callee);
      }
      const args: AstNode[] = Array.isArray(node.args) ? node.args : [];
      const settings = args.find((a) => a?.kind === '<list-expression>');
      const pk = Array.isArray(settings?.elementList) && (settings.elementList as AstNode[]).some(isPkAttribute);
      lines.push({ node, block, columns, pk });
    }
  }
  return { blocks, lines };
}

function refuse(file: string, message: string, line?: number, reason?: DbmlEditRefused['reason']): never {
  throw new DbmlEditRefused(file, message, line, reason);
}

/** The reader's options for an edit's file: its schema folder, when the caller named it. */
function schemaOptions(options: EditTableDbmlOptions): { schemaFolder?: string } {
  return options.schemaFolder !== undefined ? { schemaFolder: options.schemaFolder } : {};
}

/**
 * Edit an existing table file so it reads as `desired` (§4.5), splicing
 * only what changes. Laws 1–5 hold: `editTableDbml(t, read(t))` is `t`
 * byte for byte; the edit is idempotent; the result reads back as
 * `desired`; bytes outside changed nodes are kept; and a file that parsed
 * in 9.1.1, 10.3.1 and 11.0.0 still does. A leading byte-order mark is kept.
 *
 * Throws {@link DbmlEditRefused} for a file the reader cannot read or will
 * not let ERD Studio edit (a `use`, `Ref` or inline `ref:` line to move
 * first), a schema change without `options.requalify` (a DBML table's
 * schema is its folder: moving the table changes it), and a change to a
 * property another file's Metadata block sets.
 *
 * A nested `records` block (sample rows, D37) follows its columns
 * (`records.ts`): a rename re-spells its list name, a drop cuts the name
 * and that value from every row, and the block goes with its last listed
 * column. A drop that would start a later row with a sign is refused, and
 * every write to such a file is read back and refused unless its rows are
 * the old rows projected through the edit. The table's `sampleData` sidecar
 * is never read: the rows written are always the file's own.
 */
export function editTableDbml(oldText: string, desired: SemanticTable, options: EditTableDbmlOptions = {}): string {
  return refuseOverlaps(options.file ?? `${options.fileStem ?? desired.name}.dbml`, () => editTable(oldText, desired, options));
}

/** Which meta a table edit touches: `''` for the table's own, `c:<column, lower-case>` for a column's. */
function metaOwnerId(column: string | undefined): string {
  return column === undefined ? '' : `c:${column.toLowerCase()}`;
}

/** The edit, kept in meta key order, then held to the sample-rows safety net. */
function editTable(oldText: string, desired: SemanticTable, options: EditTableDbmlOptions): string {
  const net: SampleRowsNet = {};
  return keepsSampleRows(oldText, editTableKeepingMetaOrder(oldText, desired, options, net), net, options.parser ?? PINNED_PARSER);
}

/**
 * What the safety net needs to know about the input's sample rows (D37):
 * set by {@link editTableOnce} when the table holds a nested `records` block.
 */
interface SampleRowsNet {
  value?: {
    file: string;
    /** The block's cells as the input holds them. */
    before: RecordsCells;
    plan: RecordsPlan;
    /** The problem codes the input was read with. */
    problems: ReadonlySet<string>;
    /** The output's stem and schema folder, as the reader is to read it. */
    stem: string;
    schemaFolder?: string;
  };
}

/**
 * The safety net on every write to a table with sample rows (D37): the
 * output must read (a real compile) as a writable table with no error, and
 * no problem inside a block, that the input did not have (a new warning
 * elsewhere is the edit's own, as in a file without rows), and its block
 * must hold exactly the old rows projected
 * through the edit ({@link expectedSampleRows}). Otherwise the edit is
 * refused, naming only the file and the block's line.
 */
function keepsSampleRows(oldText: string, out: string, net: SampleRowsNet, parser: DbmlParserModule): string {
  const at = net.value;
  if (!at || out === oldText) return out;
  const refuseNet = (): never => refuse(at.file, recordsOutOfStepMessage(at.file, at.plan.line), at.plan.line, 'sampleRows');
  const text = stripBom(out);
  let held: string;
  try {
    const reading = readTableFile(text, at.stem, at.schemaFolder !== undefined ? { schemaFolder: at.schemaFolder } : {}, parser).reading;
    if (!reading.ok || !reading.writable) return refuseNet();
    const blocks = recordsBlocksOf(compileOne(text, parser).ast).filter((b) => b.nested);
    // A new problem is the rows' only when it is an error or sits in a block: a warning the edit itself
    // brings elsewhere (a Move that keeps an old `schema:` property) is the writer's own answer, as without rows.
    const inBlock = (line: number | undefined): boolean => line !== undefined
      && blocks.some((b) => line >= lineAt(text, b.node.start) && line <= lineAt(text, b.node.end));
    if (reading.problems.some((p) => !at.problems.has(String(p.code)) && (p.severity === 'error' || inBlock(p.line)))) return refuseNet();
    held = JSON.stringify(blocks.length === 0 ? null : blocks.length === 1 ? recordsCellsOf(text, blocks[0]) : blocks.length);
  } catch (err) {
    if (err instanceof DbmlEditRefused) throw err;
    return refuseNet();
  }
  if (held !== JSON.stringify(expectedSampleRows(at.before, at.plan))) refuseNet();
  return out;
}

/**
 * Edit, then read the result back: a meta map the splice left in another key
 * order (a new non-text entry joining `meta_json` before later text entries, a
 * value moving between text and non-text) is edited again with that owner's
 * meta properties rewritten whole, the way a new file writes them. The order
 * is what the canvas and the exports show, so an edit keeps it as YAML does.
 */
function editTableKeepingMetaOrder(oldText: string, desired: SemanticTable, options: EditTableDbmlOptions, net: SampleRowsNet): string {
  const touched = new Set<string>();
  const out = editTableOnce(oldText, desired, options, new Set(), touched, net);
  if (touched.size === 0) return out;
  const stem = options.fileStem ?? desired.name;
  const readBack = readTableFile(stripBom(out), stem, schemaOptions(options), options.parser ?? PINNED_PARSER).reading;
  if (!readBack.ok) return out;
  const keysOf = (meta: Meta | undefined): string => JSON.stringify(Object.keys(readMeta(meta) ?? {}));
  const reordered = new Set<string>();
  for (const id of touched) {
    if (id === '') {
      if (keysOf(readBack.table.meta) !== keysOf(desired.meta)) reordered.add(id);
      continue;
    }
    const want = (desired.columns ?? []).find((c) => metaOwnerId(c.name) === id);
    const got = (readBack.table.columns ?? []).find((c) => metaOwnerId(c.name) === id);
    if (want && got && keysOf(got.meta) !== keysOf(want.meta)) reordered.add(id);
  }
  return reordered.size === 0 ? out : editTableOnce(oldText, desired, options, reordered, new Set(), net);
}

function editTableOnce(
  oldText: string,
  desired: SemanticTable,
  options: EditTableDbmlOptions,
  rewriteMeta: ReadonlySet<string>,
  touchedMeta: Set<string>,
  net: SampleRowsNet = {},
): string {
  const parser = options.parser ?? PINNED_PARSER;
  const hadBom = oldText.charCodeAt(0) === 0xfeff;
  const text = stripBom(oldText);
  let compiled: ReturnType<typeof compileOne>;
  try {
    compiled = compileOne(text, parser);
  } catch (err) {
    // The reader reports a parser that throws as "The DBML parser stopped"; the writer refuses the same way.
    const file = options.file ?? `${options.fileStem ?? desired.name}.dbml`;
    const stopped = parserStoppedMessage(err, text).replace(/\.$/, '');
    refuse(file, `Fix the DBML in ${file} first (${stopped.charAt(0).toLowerCase()}${stopped.slice(1)}). ERD Studio never rewrites a file it cannot read.`);
  }
  const tableNodes = topLevel(compiled.ast).filter((n) => elementType(n)?.toLowerCase() === 'table');
  const declared = tableNodes.length > 0 ? plainNames(tableNodes[0].name) : null;
  const stem = options.fileStem ?? (declared && declared.length > 0 ? declared[declared.length - 1] : desired.name);
  const file = options.file ?? `${stem}.dbml`;

  const read = readTableFile(text, stem, schemaOptions(options), parser);
  const reading = read.reading;
  if (!reading.ok) {
    const line = reading.error.line;
    const where = line !== undefined && !/^line \d/i.test(reading.error.message) ? `line ${line}: ` : '';
    refuse(file, `Fix the DBML in ${file} first (${where}${reading.error.message.replace(/\.$/, '')}). ERD Studio never rewrites a file it cannot read.`, line);
  }
  if (!reading.writable) {
    const problem = reading.problems.find((p) => p.code === 'useInTableFile' || p.code === 'refInTableFile' || p.code === 'inlineRefInTableFile');
    // R1 (D37): sample rows that do not read. The writer never splices a block it could not parse.
    const records = problem ? undefined : reading.problems.find((p) => p.code === 'recordsUnreadable');
    if (records) refuse(file, recordsUnreadableRefusal(file, records.line), records.line);
    refuse(file, `${file}: ${problem?.message ?? 'move the use, Ref or ref: lines out of the table file first.'}`, problem?.line);
  }
  const tableNode = tableNodes[0];
  const current = reading.table;
  // What each field was read from: the table's settings and each column's, aligned with `current.columns`.
  const fields: TableFieldSettings = read.fields!;
  const eol = eolOf(text);
  const edits: TextEdit[] = [];
  const plans = new Map<AstNode | string, ListPlan>();
  const removedNodes = new Set<AstNode>();

  // --- Columns as the file holds them, aligned with the reading -----------
  const allColumnNodes = columnNodesOf(tableNode);
  const columnNodes = allColumnNodes.filter((c) => !c.placeholder);
  const currentColumns = current.columns ?? [];
  if (columnNodes.length !== currentColumns.length
    || columnNodes.some((c, i) => c.name.toLowerCase() !== currentColumns[i].name.toLowerCase())) {
    refuse(file, `ERD Studio could not line up the columns of ${file} with what it read; edit the file by hand.`);
  }
  const indentUnit = allColumnNodes.length > 0 ? indentAt(text, allColumnNodes[0].node.start) || '  ' : '  ';

  // --- Metadata blocks in this file (D25) ---------------------------------
  const aliasParts = plainNames(tableNode.alias);
  const blocks: MetadataBlock[] = metadataBlocksOf(compiled.ast, current.name, aliasParts && aliasParts.length === 1 ? aliasParts[0] : undefined);

  const tableSetters = settersOf(tableNode.attributeList, blocks);
  for (const node of Array.isArray(tableNode.body?.body) ? (tableNode.body.body as AstNode[]) : []) {
    if (elementType(node)?.toLowerCase() === 'note') {
      tableSetters.push({ name: 'note', key: 'note', prefixed: false, where: 'body', node, value: noteElementValue(node) });
    }
  }

  const planFor = (list: AstNode | undefined, ownerKey: AstNode | string, anchor: number, multiLineWhenNew: boolean): ListPlan => {
    const key = list ?? ownerKey;
    let plan = plans.get(key);
    if (!plan) {
      const elements: AstNode[] = Array.isArray(list?.elementList) ? list!.elementList : [];
      const order = ownerKey === 'table' || (list !== undefined && list === tableNode.attributeList) ? TABLE_KEY_ORDER : COLUMN_KEY_ORDER;
      plan = {
        list: list ?? null,
        anchor,
        elements: new Array(elements.length).fill(undefined),
        added: [],
        multiLineWhenNew,
        // Each setting's place in the canonical order, so a new one goes among them (W2).
        orders: elements.map((e) => (e?.kind === '<attribute>' ? existingKeyOrder(order, attributeName(e), order === TABLE_KEY_ORDER ? 'table' : 'column') : OTHER_ORDER)),
      };
      plans.set(key, plan);
    }
    return plan;
  };

  /** The foreign Metadata block that sets one of `names` (exact, lower-case setting names) of the table or `column`. */
  const foreignSetter = (names: readonly string[], column?: string): ForeignDbmlMetadata | undefined =>
    (options.foreignMetadata ?? []).find((m) => names.includes(m.property.toLowerCase())
      && (column === undefined ? m.column === undefined : m.column !== undefined && m.column.toLowerCase() === column.toLowerCase()));

  /** Refuse to change a property a Metadata block in another file sets (D25): the edit would not stick there. */
  const refuseForeign = (blocked: ForeignDbmlMetadata | undefined, label: string): void => {
    if (blocked) refuse(file, `${label} is set by a Metadata block in ${blocked.file}:${blocked.line}; edit it there.`, blocked.line);
  };

  /** A typed setting (`role`, `grain`, `note`, …), in either of its spellings (`erd_` or not). */
  const checkForeign = (property: string, column?: string): void => {
    refuseForeign((options.foreignMetadata ?? []).find((m) => bareDbmlProperty(m.property.toLowerCase()) === property
      && (column === undefined ? m.column === undefined : m.column !== undefined && m.column.toLowerCase() === column.toLowerCase())), property);
  };

  const effective = effectiveTypedSetter;

  const setValue = (setter: Setter, valueText: string): void => {
    if (!setter.value) return;
    if (setter.where === 'inline') {
      const plan = planFor(setter.list, setter.list!, 0, false);
      const attribute = setter.node;
      plan.elements[setter.index!] = text.slice(attribute.start, setter.value.start) + valueText + text.slice(setter.value.end, attribute.end);
    } else {
      edits.push({ start: setter.value.start, end: setter.value.end, text: valueText });
    }
  };

  const removeSetter = (setter: Setter): void => {
    if (setter.where === 'inline') {
      planFor(setter.list, setter.list!, 0, false).elements[setter.index!] = null;
    } else if (!removedNodes.has(setter.node)) {
      removedNodes.add(setter.node);
      edits.push(cutEdit(text, setter.node));
    }
  };

  /**
   * Set (or clear, with `undefined`) one property of the table or a column:
   * the effective setter's value is spliced; a cleared property loses every
   * setter, so nothing resurfaces; a new one is appended to the inline list.
   */
  const setProperty = (
    setters: readonly Setter[],
    key: string,
    valueText: string | undefined,
    owner: { column?: string; list: AstNode | undefined; ownerKey: AstNode | string; anchor: number; multiLine: boolean; order: readonly string[] },
    addText?: string,
  ): void => {
    const mine = setters.filter((s) => s.key === key);
    checkForeign(key, owner.column);
    if (valueText === undefined) {
      for (const setter of mine) removeSetter(setter);
      return;
    }
    const target = effective(mine);
    if (target && target.value) {
      setValue(target, valueText);
      return;
    }
    planFor(owner.list, owner.ownerKey, owner.anchor, owner.multiLine).added.push({
      order: keyOrder(owner.order, key),
      text: addText ?? `${key}: ${valueText}`,
    });
  };

  /**
   * Set (or clear, with `undefined`) the table's rationale-home field `key`:
   * the setting the reader read it from is spliced, whichever of its
   * spellings that is (`purpose`, `rationale_purpose`, an `erd_` one, inline
   * or in a block); a clear removes every spelling of the field, so nothing
   * resurfaces, and never a `meta_<key>` (another home). A new value goes
   * into a setting of the field that is there but empty (the first in
   * precedence order), else bare into the inline list.
   */
  const setRationale = (key: keyof Rationale, want: string | undefined): void => {
    const names = rationaleSettingNames(key);
    refuseForeign(foreignSetter(names), rationaleKeyToFieldKey(key));
    const mine = tableSetters.filter((s) => names.includes(s.name));
    if (want === undefined) {
      for (const setter of mine) removeSetter(setter);
      return;
    }
    const winner = fields.table.rationaleWinners.get(key);
    const held = winner ?? names.find((n) => mine.some((s) => s.name === n));
    const target = held !== undefined ? effectiveSetter(mine.filter((s) => s.name === held)) : undefined;
    if (target?.value) {
      setValue(target, dbmlString(want));
      return;
    }
    planFor(tableOwner.list, tableOwner.ownerKey, tableOwner.anchor, tableOwner.multiLine).added.push({
      order: rationaleOrder(key),
      text: rationaleSetting(key, want),
    });
  };

  /** Where the body's first line starts: after the `{` line when only a comment follows the brace, else straight after `{`. */
  const afterBrace = (): number => {
    const brace = tableNode.body.blockOpenBrace as AstNode;
    const end = nextLineStart(text, brace.end);
    return /^[ \t]*(\/\/[^\n]*)?\r?\n?$/.test(text.slice(brace.end, end)) ? end : brace.end;
  };

  /**
   * A whole-block cut that leaves no blank line before the Table's `}` (D35):
   * when only the closing brace follows the block, the blank lines above it
   * go with it.
   */
  const blockCutBeforeBrace = (cut: TextEdit): TextEdit => {
    const close = tableNode.body.blockCloseBrace as AstNode | undefined;
    if (!close || !startsItsLine(text, close.start) || cut.end !== lineStartOf(text, close.start) || cut.start !== lineStartOf(text, cut.start)) return cut;
    let start = cut.start;
    while (start > 0) {
      const previous = lineStartOf(text, start - 1);
      if (!/^[ \t\r]*\n$/.test(text.slice(previous, start))) break;
      start = previous;
    }
    return { ...cut, start };
  };

  const tableOwner = {
    list: tableNode.attributeList as AstNode | undefined,
    ownerKey: 'table',
    anchor: tableNode.body.start as number,
    multiLine: true,
    order: TABLE_KEY_ORDER,
  };

  // --- Table name and schema ----------------------------------------------------
  // The name is spliced only on a rename; a case-only difference without one keeps the file's spelling.
  const renaming = desired.name !== reading.declaredName && options.rename === true;
  if (desired.name !== reading.declaredName && !renaming && desired.name.toLowerCase() !== reading.declaredName.toLowerCase()) {
    refuse(file, `${file} declares Table ${reading.declaredName}, not ${desired.name}; a rename must say so.`);
  }
  // The schema is the Table's qualifier (§1.2): unset or the same (exactly) keeps it; another one is a move.
  const desiredSchema = present(desired.schema);
  const requalifyTo = desiredSchema !== undefined && desiredSchema !== current.schema ? desiredSchema : undefined;
  if (requalifyTo !== undefined && options.requalify !== true) {
    refuse(file, 'The schema of a DBML table is its folder: move the table to change it.', lineAt(text, tableNode.start));
  }
  /** A table name's leaves re-spelled: the qualifier replaced (or put before an unqualified name), the name renamed. */
  const respellName = (leaves: readonly AstNode[], nameAt: number): void => {
    const leaf = leaves[nameAt];
    if (!leaf) return;
    const qualifierLeaf = nameAt > 0 ? leaves[nameAt - 1] : undefined;
    if (requalifyTo !== undefined && qualifierLeaf) edits.push({ start: qualifierLeaf.start, end: qualifierLeaf.end, text: dbmlName(requalifyTo) });
    const prefix = requalifyTo !== undefined && !qualifierLeaf ? `${dbmlName(requalifyTo)}.` : '';
    if (renaming || prefix !== '') {
      edits.push({ start: leaf.start, end: leaf.end, text: `${prefix}${renaming ? dbmlName(desired.name) : text.slice(leaf.start, leaf.end)}` });
    }
  };
  {
    const leaves = nameLeaves(tableNode.name);
    respellName(leaves, leaves.length - 1);
    // The Metadata blocks are retargeted below, once the blocks of removed columns are known.
  }

  // --- Table properties ------------------------------------------------------
  const simple: Array<[string, string | undefined, string | undefined]> = [
    [DBML_RICH_TABLE_PROPERTIES.role, present(desired.modelRole), present(current.modelRole)],
    [DBML_RICH_TABLE_PROPERTIES.grain, present(desired.grain), present(current.grain)],
    [DBML_RICH_TABLE_PROPERTIES.alias, present(desired.alias?.trim()), present(current.alias)],
  ];
  for (const [key, want, have] of simple) {
    if (want === have) continue;
    setProperty(tableSetters, key, want === undefined ? undefined : dbmlString(want), tableOwner);
  }
  // The table's rationale-home fields, each edited in the spelling it was read from.
  for (const key of RATIONALE_FIELD_KEYS) {
    const want = present(desired.rationale?.[key]);
    if (want === present(current.rationale?.[key])) continue;
    setRationale(key, want);
  }
  planMeta(tableSetters, fields.table, current.meta, desired.meta, tableOwner, undefined, '', 'table');

  // Description: the effective `note` (a block's, else the body Note, else the header setting).
  const wantDescription = noteValue(desired.description);
  if (wantDescription !== noteValue(current.description)) {
    const mine = tableSetters.filter((s) => s.key === 'note');
    checkForeign('note');
    if (wantDescription === undefined) {
      for (const setter of mine) removeSetter(setter);
    } else {
      const target = effective(mine);
      if (target?.value) {
        setValue(target, dbmlString(wantDescription));
      } else {
        // A new body Note, the first line of the body and a blank line after it (W1).
        const at = afterBrace();
        const prefix = at === 0 || text[at - 1] === '\n' ? '' : eol;
        const blank = /^[ \t]*\r?\n/.test(text.slice(at)) ? '' : eol;
        edits.push({ start: at, end: at, text: `${prefix}${indentUnit}Note: ${dbmlString(wantDescription)}${eol}${blank}` });
      }
    }
  }

  // --- Columns -------------------------------------------------------------
  const desiredColumns = desired.columns ?? [];
  const matchOf = matchColumns(currentColumns.map((c) => c.name), desiredColumns.map((c) => c.name)); // desired index → current index
  const used = new Set<number>(matchOf.values());
  const currentOf = new Map<number, number>(); // current index → desired index
  for (const [di, ci] of matchOf) currentOf.set(ci, di);
  const renamedColumns = new Map<string, string>(); // current real spelling → desired spelling
  for (const [di, ci] of matchOf) {
    if (desiredColumns[di].name !== currentColumns[ci].name) renamedColumns.set(currentColumns[ci].name, desiredColumns[di].name);
  }

  // Primary key: touched only when the set changes (§4.5).
  const currentPk = new Set<string>();
  currentColumns.forEach((c, ci) => {
    if (!c.isPrimaryKey) return;
    const di = currentOf.get(ci);
    currentPk.add(di === undefined ? `\u0000removed:${ci}` : desiredColumns[di].name.toLowerCase());
  });
  const desiredPkColumns = desiredColumns.filter((c) => c.isPrimaryKey);
  const desiredPk = new Set(desiredPkColumns.map((c) => c.name.toLowerCase()));
  const pkChanged = currentPk.size !== desiredPk.size || [...desiredPk].some((n) => !currentPk.has(n));
  const singlePk = desiredPkColumns.length === 1 ? desiredPkColumns[0].name.toLowerCase() : undefined;

  const removedColumnNames = new Set(currentColumns.filter((_, i) => !used.has(i)).map((c) => c.name));
  const columnEdits = new Map<number, TextEdit[]>(); // current index → edits inside the column node

  matchOf.forEach((ci, di) => {
    const want = desiredColumns[di];
    const have = currentColumns[ci];
    const node = columnNodes[ci];
    const own: TextEdit[] = [];
    if (want.name !== have.name) {
      own.push({ start: node.node.callee.start, end: node.node.callee.end, text: dbmlName(want.name) });
      for (const block of blocks) {
        if (block.kind === 'column' && block.column!.toLowerCase() === have.name.toLowerCase()) {
          const leaf = block.leaves[block.leaves.length - 1];
          edits.push({ start: leaf.start, end: leaf.end, text: dbmlName(want.name) });
        }
      }
    }
    if ((want.dataType ?? '') !== (have.dataType ?? '')) {
      if (node.type) {
        own.push({ start: node.type.start, end: node.type.end, text: dbmlColumnType(want.dataType ?? '') });
      } else {
        own.push({ start: node.node.callee.end, end: node.node.callee.end, text: ` ${dbmlColumnType(want.dataType ?? '')}` });
      }
    }
    columnEdits.set(ci, own);
    const setters = settersOf(node.settings, blocks, have.name);
    const anchor = node.type ? node.type.end : node.node.callee.end;
    const owner = { column: have.name, list: node.settings, ownerKey: node.node, anchor, multiLine: false, order: COLUMN_KEY_ORDER };

    if (pkChanged) {
      const isPk = singlePk !== undefined && want.name.toLowerCase() === singlePk;
      const flags = setters.filter((s) => s.where === 'inline' && isPkAttribute(s.node));
      if (isPk && flags.length === 0) {
        planFor(owner.list, owner.ownerKey, owner.anchor, false).added.push({ order: keyOrder(COLUMN_KEY_ORDER, 'pk'), text: 'pk' });
      } else if (!isPk) {
        for (const flag of flags) removeSetter(flag);
      } else {
        for (const flag of flags.slice(1)) removeSetter(flag);
      }
    }
    const wantNote = noteValue(want.description);
    if (wantNote !== noteValue(have.description)) {
      setProperty(setters, 'note', wantNote === undefined ? undefined : dbmlString(wantNote), owner);
    }
    const flag = (key: string, w: boolean | undefined, h: boolean | undefined): void => {
      if (!!w === !!h) return;
      setProperty(setters, key, w ? "'true'" : undefined, owner);
    };
    flag(DBML_RICH_COLUMN_PROPERTIES.naturalKey, want.isNaturalKey, have.isNaturalKey);
    flag(DBML_RICH_COLUMN_PROPERTIES.foreignKey, want.isForeignKey, have.isForeignKey);
    const wantScd = want.scdType === 0 || want.scdType === 1 || want.scdType === 2 ? want.scdType : undefined;
    if (wantScd !== have.scdType) {
      setProperty(setters, DBML_RICH_COLUMN_PROPERTIES.scdType, wantScd === undefined ? undefined : dbmlString(String(wantScd)), owner);
    }
    const wantAdditive = present(want.additiveType);
    if (wantAdditive !== present(have.additiveType)) {
      setProperty(setters, DBML_RICH_COLUMN_PROPERTIES.additiveType, wantAdditive === undefined ? undefined : dbmlString(wantAdditive), owner);
    }
    const metas = planNativeSettings(setters, have.meta, want.meta, owner);
    planMeta(setters, fields.columns[ci], metas.have, metas.want, owner, have.name, metaOwnerId(want.name), 'column');
  });

  // Metadata Column blocks of removed columns go with them.
  for (const block of blocks) {
    if (block.kind === 'column' && [...removedColumnNames].some((n) => n.toLowerCase() === block.column!.toLowerCase())) {
      removedNodes.add(block.node);
      edits.push(cutEdit(text, block.node));
    }
  }
  // A table rename or a new qualifier retargets every Metadata block that stays (a cut one goes whole).
  if (renaming || requalifyTo !== undefined) {
    for (const block of blocks) {
      if (removedNodes.has(block.node) || block.viaAlias) continue; // an alias names the table whatever its name or schema
      respellName(block.leaves, block.kind === 'table' ? block.leaves.length - 1 : block.leaves.length - 2);
    }
  }

  // Index lines: the primary key when its set changed, renamed columns, and lines naming a removed column.
  const { blocks: indexBlocks, lines: indexLines } = indexLinesOf(tableNode);
  const cutIndexLines = new Set<AstNode>();
  const indexEdits: TextEdit[] = [];
  const lateEdits: TextEdit[] = [];
  let pkLineWritten = false;
  const pkTuple = `(${desiredPkColumns.map((c) => dbmlName(c.name)).join(', ')}) [pk]`;
  for (const line of indexLines) {
    if (line.pk && pkChanged) {
      if (desiredPkColumns.length >= 2 && !pkLineWritten) {
        indexEdits.push({ start: line.node.start, end: line.node.end, text: pkTuple });
        pkLineWritten = true;
      } else {
        cutIndexLines.add(line.node);
      }
      continue;
    }
    if (line.columns.map(leafName).some((n) => removedColumnNames.has(n))) {
      cutIndexLines.add(line.node);
      continue;
    }
    for (const leaf of line.columns) {
      const to = renamedColumns.get(leafName(leaf));
      if (to !== undefined) indexEdits.push({ start: leaf.start, end: leaf.end, text: dbmlName(to) });
    }
  }
  let pkBlock: AstNode | undefined;
  if (pkChanged && desiredPkColumns.length >= 2 && !pkLineWritten) {
    pkBlock = indexBlocks[0];
    if (pkBlock) {
      const close = pkBlock.body.blockCloseBrace as AstNode;
      const existing = indexLines.find((l) => l.block === pkBlock && !cutIndexLines.has(l.node));
      const indent = existing ? indentAt(text, existing.node.start) : indentAt(text, pkBlock.start) + indentUnit;
      const alone = startsItsLine(text, close.start);
      const at = alone ? lineStartOf(text, close.start) : close.start;
      indexEdits.push({ start: at, end: at, text: `${alone ? '' : eol}${indent}${pkTuple}${eol}` });
    } else {
      const body: AstNode[] = Array.isArray(tableNode.body?.body) ? tableNode.body.body : [];
      // Before a body Note that comes after the columns (the pre-2.0 layout), else last in the body.
      const lastColumnEnd = Math.max(0, ...allColumnNodes.map((c) => c.node.end as number));
      const note = body.find((n) => elementType(n)?.toLowerCase() === 'note' && n.start > lastColumnEnd);
      const close = tableNode.body.blockCloseBrace as AstNode;
      const at = note ? attachedStart(text, note) : startsItsLine(text, close.start) ? lineStartOf(text, close.start) : close.start;
      const prefix = at === 0 || text[at - 1] === '\n' ? '' : eol;
      // Pushed last, so a new column inserted at the same place comes before it.
      lateEdits.push({ start: at, end: at, text: `${prefix}${indentUnit}indexes {${eol}${indentUnit}${indentUnit}${pkTuple}${eol}${indentUnit}}${eol}` });
    }
  }
  for (const block of indexBlocks) {
    const lines = indexLines.filter((l) => l.block === block);
    const others = (Array.isArray(block.body?.body) ? (block.body.body as AstNode[]) : []).filter((n) => n?.kind !== '<function-application>');
    const emptied = block !== pkBlock && lines.length > 0 && lines.every((l) => cutIndexLines.has(l.node)) && others.length === 0;
    if (emptied) {
      edits.push(cutEdit(text, block));
      continue;
    }
    for (const l of lines) if (cutIndexLines.has(l.node)) edits.push(cutEdit(text, l.node));
  }
  for (const e of indexEdits) {
    const inCutBlock = indexBlocks.some((b) => b !== pkBlock && e.start >= b.start && e.end <= b.end
      && indexLines.filter((l) => l.block === b).every((l) => cutIndexLines.has(l.node)));
    if (!inCutBlock) edits.push(e);
  }

  // Sample rows (D37): the nested records block follows its columns, as index lines do. Its splices go in
  // before the reorder rebuild, so a block among the columns carries them into its moved copy.
  const recordsBlock = recordsBlocksOf(compiled.ast).find((b) => b.nested);
  if (recordsBlock) {
    const { edits: recordsEdits, plan } = planRecordsSplices({
      text,
      block: recordsBlock,
      current: currentColumns.map((c) => c.name),
      desired: desiredColumns.map((c) => c.name),
      matchOf,
      file,
    });
    if (plan.cutBlock) {
      edits.push(blockCutBeforeBrace(recordsEdits[0]));
    } else {
      edits.push(...recordsEdits);
    }
    net.value = {
      file,
      before: recordsCellsOf(text, recordsBlock),
      plan,
      problems: new Set(reading.problems.map((p) => String(p.code))),
      stem: renaming ? desired.name : stem,
      ...(requalifyTo !== undefined ? { schemaFolder: requalifyTo } : options.schemaFolder !== undefined ? { schemaFolder: options.schemaFolder } : {}),
    };
  }

  // --- Render the column changes -------------------------------------------
  // Settings lists first, so a column's block holds all of its own edits.
  const listEditsByOwner = new Map<AstNode | string, TextEdit[]>();
  for (const [key, plan] of plans) {
    listEditsByOwner.set(key, renderListPlan(text, plan, eol));
  }
  const columnOwnEdits = (ci: number): TextEdit[] => {
    const node = columnNodes[ci];
    return [
      ...(columnEdits.get(ci) ?? []),
      ...(node.settings ? listEditsByOwner.get(node.settings) ?? [] : []),
      ...(listEditsByOwner.get(node.node) ?? []),
    ];
  };
  for (const [key, list] of listEditsByOwner) {
    const isColumn = columnNodes.some((c) => c.node === key || (c.settings !== undefined && c.settings === key));
    if (!isColumn) edits.push(...list);
  }

  const placeholderNodes = allColumnNodes.filter((c) => c.placeholder);
  const newLine = (d: number): string =>
    `${indentUnit}${columnLine(desiredColumns[d], singlePk !== undefined && desiredColumns[d].name.toLowerCase() === singlePk)}`;

  const matchedInDesiredOrder = desiredColumns.map((_, di) => matchOf.get(di)).filter((ci): ci is number => ci !== undefined);
  const reordered = matchedInDesiredOrder.some((ci, i) => i > 0 && ci < matchedInDesiredOrder[i - 1]);

  if (!reordered) {
    for (const [ci] of columnNodes.entries()) {
      if (used.has(ci)) edits.push(...columnOwnEdits(ci));
      else edits.push(cutEdit(text, columnNodes[ci].node));
    }
    if (desiredColumns.length > 0) {
      for (const p of placeholderNodes) edits.push(cutEdit(text, p.node));
    }
    // New columns go after the line of the previous desired column; the first before the first kept column.
    const firstKept = columnNodes.find((_, ci) => used.has(ci));
    // With no column kept, new ones go where the first column was (after a body Note that comes first).
    const firstColumn = firstKept ?? allColumnNodes[0];
    let anchor: number = firstColumn ? attachedStart(text, firstColumn.node, afterBrace()) : afterBrace();
    desiredColumns.forEach((_, di) => {
      const ci = matchOf.get(di);
      if (ci !== undefined) {
        anchor = columnNodes[ci].node.fullEnd;
        return;
      }
      const needsBreak = anchor > 0 && text[anchor - 1] !== '\n';
      edits.push({ start: anchor, end: anchor, text: `${needsBreak ? eol : ''}${newLine(di)}${eol}` });
    });
    if (desiredColumns.length === 0 && placeholderNodes.length === 0) {
      const at = firstColumn ? attachedStart(text, firstColumn.node, afterBrace()) : afterBrace();
      const needsBreak = at > 0 && text[at - 1] !== '\n';
      edits.push({ start: at, end: at, text: `${needsBreak ? eol : ''}${indentUnit}${PLACEHOLDER_LINE}${eol}` });
    }
  } else {
    // Rebuild the column region: each block (its lines and the comment lines above it) in the desired order.
    const floor = (tableNode.body.blockOpenBrace as AstNode).end as number;
    const blockOf = (node: AstNode): { start: number; end: number } => ({
      start: Math.max(lineStartOf(text, node.fullStart), floor),
      end: node.fullEnd,
    });
    const regionNodes = allColumnNodes.map((c) => c.node);
    const regionStart = Math.min(...regionNodes.map((n) => blockOf(n).start));
    const regionEnd = Math.max(...regionNodes.map((n) => blockOf(n).end));
    const body: AstNode[] = Array.isArray(tableNode.body?.body) ? tableNode.body.body : [];
    const strays = body.filter((n) => n?.kind !== '<function-application>' && n.start >= regionStart && n.end <= regionEnd);
    const withEol = (s: string): string => (s.endsWith('\n') ? s : s + eol);
    // A late insert inside the region (a new indexes block before a body Note among the columns)
    // is emitted with the region, before the element it was anchored to.
    const inside = (e: TextEdit): boolean => e.start === e.end && e.start > regionStart && e.start < regionEnd;
    const pending = lateEdits.filter(inside).sort((a, b) => a.start - b.start);
    for (const e of pending) lateEdits.splice(lateEdits.indexOf(e), 1);
    const pieces: string[] = [];
    desiredColumns.forEach((_, di) => {
      const ci = matchOf.get(di);
      if (ci === undefined) {
        pieces.push(`${newLine(di)}${eol}`);
        return;
      }
      const span = blockOf(columnNodes[ci].node);
      pieces.push(withEol(sliceWithEdits(text, columnOwnEdits(ci), span.start, span.end)));
    });
    // A removed column's block loses its own lines, never the comment lines above them (the cut rule).
    columnNodes.forEach((c, ci) => {
      if (used.has(ci)) return;
      const span = blockOf(c.node);
      const above = text.slice(span.start, Math.max(span.start, lineStartOf(text, c.node.start)));
      if (/\/\//.test(above)) pieces.push(withEol(above.replace(/^(?:[ \t]*\r?\n)+/, '')));
    });
    for (const stray of strays) {
      const span = blockOf(stray);
      while (pending.length > 0 && pending[0].start <= stray.start) pieces.push(withEol(pending.shift()!.text));
      pieces.push(withEol(text.slice(span.start, span.end)));
      // Edits inside a stray (an indexes line, the Note, a records block's splices) are applied to it here.
      const inside = edits.filter((e) => e.start >= span.start && e.end <= span.end);
      if (inside.length > 0) {
        const moved = sliceWithEdits(text, inside, span.start, span.end);
        // A stray cut whole (a records block whose last listed column went) leaves no blank line behind (D35).
        if (moved.trim() === '') pieces.pop();
        else pieces[pieces.length - 1] = withEol(moved);
        for (const e of inside) edits.splice(edits.indexOf(e), 1);
      }
    }
    for (const e of pending) pieces.push(withEol(e.text));
    let region = pieces.join('');
    if (!text.slice(regionStart, regionEnd).endsWith('\n') && region.endsWith(eol)) region = region.slice(0, -eol.length);
    edits.push({ start: regionStart, end: regionEnd, text: region });
  }

  const out = applyTextEdits(text, [...closeCutGaps(text, edits, lateEdits), ...lateEdits]);
  return hadBom ? `﻿${out}` : out;

  /**
   * A column's `meta.dbml` keys that DBML's own settings store (`not null`,
   * `unique`, `increment`, `default`; nativeColumnSettings.ts): a changed one
   * is set, spliced or removed as that setting, and the meta `planMeta` sees
   * leaves out every key a setting holds. A key `meta_json` holds (as 2.0
   * pre-releases wrote it) stays there while its value is the same; a value
   * no setting can hold (a `default` of `0`) goes into `meta_json`.
   */
  function planNativeSettings(
    setters: readonly Setter[],
    haveMeta: Meta | undefined,
    wantMeta: Meta | undefined,
    owner: { column?: string; list: AstNode | undefined; ownerKey: AstNode | string; anchor: number; multiLine: boolean; order: readonly string[] },
  ): { have: Meta | undefined; want: Meta | undefined } {
    const haveDbml = dbmlMetaOf(haveMeta);
    const wantDbml = dbmlMetaOf(wantMeta);
    // The reader merges the settings into a map only (a `meta.dbml` that is text leaves them unread).
    const merged = haveMeta?.[DBML_IMPORT_META_KEY] === undefined || haveDbml !== undefined;
    const stripHave = new Set<string>();
    const stripWant = new Set<string>();
    for (const { key, setting } of NATIVE_COLUMN_SETTINGS) {
      const mine = setters.filter((s) => s.name === setting);
      const held = merged && mine.length > 0;
      const haveValue = haveDbml?.[key];
      const wantValue = wantDbml?.[key];
      if (deepEqual(haveValue, wantValue)) {
        if (held) { stripHave.add(key); stripWant.add(key); }
        continue;
      }
      if (held) stripHave.add(key);
      const settingText = nativeColumnSettingText(key, wantValue);
      if (settingText === undefined) {
        for (const s of mine) removeSetter(s);
        continue;
      }
      stripWant.add(key);
      const target = effectiveSetter(mine);
      if (key === 'default' && target?.value) {
        setValue(target, nativeDefaultValueText(wantValue as string));
      } else if (mine.length === 0) {
        // `not null` replaces an explicit `null`.
        if (key === 'not_null') for (const s of setters.filter((x) => x.name === 'null')) removeSetter(s);
        planFor(owner.list, owner.ownerKey, owner.anchor, owner.multiLine).added.push({ order: keyOrder(COLUMN_KEY_ORDER, setting), text: settingText });
      }
    }
    return { have: withoutDbmlKeys(haveMeta, stripHave), want: withoutDbmlKeys(wantMeta, stripWant) };
  }

  /**
   * Meta for the table or one column: only the entries whose value changed
   * are touched (§4.5, A9). Each key's setters are every spelling of it
   * (bare, `meta_<key>`, `rationale_<key>`, their `erd_` forms, inline or in
   * a block) plus its `meta_json` entry; a change is spliced into the one the
   * reader read, a removal takes every spelling, a text value new to the file
   * gets a new file's spelling, and a non-text value goes into `meta_json`.
   */
  function planMeta(
    setters: readonly Setter[],
    read: FieldSettings,
    haveRaw: Meta | undefined,
    wantRaw: Meta | undefined,
    owner: { column?: string; list: AstNode | undefined; ownerKey: AstNode | string; anchor: number; multiLine: boolean; order: readonly string[] },
    column: string | undefined,
    id: string,
    scope: FieldScope,
  ): void {
    const have = haveRaw ?? {};
    const want = readMeta(wantRaw) ?? {};
    if (deepEqual(have, want)) return;
    touchedMeta.add(id);
    const keys = [...new Set([...Object.keys(have), ...Object.keys(want)])];
    const spellingsOf = (key: string): string[] => metaSettingNames(key, scope);
    const foreign = (key: string): ForeignDbmlMetadata | undefined => foreignSetter(spellingsOf(key), column);
    const add = (order: number, settingText: string): void => {
      planFor(owner.list, owner.ownerKey, owner.anchor, owner.multiLine).added.push({ order, text: settingText });
    };
    if (rewriteMeta.has(id) && !keys.some((k) => foreign(k) !== undefined)) {
      // The splice would reorder the map: write this owner's meta whole, in want's key order.
      // Every meta spelling goes (inline and in blocks); rationale-home and reserved settings stay.
      for (const s of setters) {
        if (s.where === 'body') continue;
        const field = fieldOfSetting(s.name, scope);
        if (field && field.home !== 'rationale') removeSetter(s);
      }
      metaSettings(want, scope).forEach((setting, i) => add(META_ORDER + i / 10000, setting));
      return;
    }
    const jsonSetters = setters.filter((s) => s.where !== 'body' && fieldOfSetting(s.name, scope)?.home === 'json');
    const jsonSetter = effective(jsonSetters);
    // The entries meta_json holds, as the reader read them (a setter it could not read holds none).
    const jsonObject: Record<string, unknown> | null = read.json ? read.json.object : jsonSetter ? {} : null;
    const nextJson: Record<string, unknown> = {};
    const put = (key: string, value: unknown): void => {
      Object.defineProperty(nextJson, key, { value, enumerable: true, writable: true, configurable: true });
    };
    for (const [k, v] of Object.entries(jsonObject ?? {})) put(k, v);
    for (const key of keys) {
      const hasWant = Object.prototype.hasOwnProperty.call(want, key);
      const hasHave = Object.prototype.hasOwnProperty.call(have, key);
      const value = want[key];
      if (hasWant && hasHave && deepEqual(have[key], value)) continue;
      const names = spellingsOf(key);
      const held = setters.filter((s) => s.where !== 'body' && names.includes(s.name));
      refuseForeign(foreign(key), `meta ${key}`);
      const winner = read.metaWinners.get(key);
      const own = ownMetaSpelling(key, value, scope);
      if (!hasWant) {
        for (const s of held) removeSetter(s);
        delete nextJson[key];
      } else if (typeof value !== 'string') {
        // Not text: only meta_json can hold it.
        for (const s of held) removeSetter(s);
        put(key, value);
      } else if (winner?.kind === 'setting' && held.some((s) => s.name === winner.name)) {
        // Edited where it is read: that spelling, inline or in its block.
        setValue(effectiveSetter(held.filter((s) => s.name === winner.name))!, dbmlString(value));
      } else if (winner?.kind === 'json' && typeof have[key] === 'string') {
        // Text that meta_json holds stays there.
        put(key, value);
      } else if (own !== undefined) {
        // New to the file, or a non-text value turning to text: a new file's spelling.
        const name = ownMetaSettingName(key, own);
        const existing = held.filter((s) => s.name === name);
        if (existing.length > 0 && effectiveSetter(existing)!.value) setValue(effectiveSetter(existing)!, dbmlString(value));
        else add(META_ORDER, `${name}: ${dbmlString(value)}`);
        delete nextJson[key];
      } else {
        put(key, value);
      }
    }
    if (deepEqual(nextJson, jsonObject ?? {})) return;
    if (Object.keys(nextJson).length === 0) {
      for (const s of jsonSetters) removeSetter(s);
    } else if (jsonSetter) {
      setValue(jsonSetter, dbmlString(JSON.stringify(nextJson)));
    } else {
      add(META_JSON_ORDER, `${DBML_RICH_META_JSON_PROPERTY}: ${dbmlString(JSON.stringify(nextJson))}`);
    }
  }
}

/**
 * Which current column each desired column is (desired index → current
 * index): the same name, then the same name in another case, then, when
 * exactly one column went and one came at the same place, a rename. The
 * one rule the table writer and the relationships planner share, so a Ref
 * follows a column rename exactly when the table file does.
 */
export function matchColumns(current: readonly string[], desired: readonly string[]): Map<number, number> {
  const matchOf = new Map<number, number>();
  const used = new Set<number>();
  desired.forEach((d, di) => {
    const ci = current.findIndex((c, i) => !used.has(i) && c === d);
    if (ci >= 0) { matchOf.set(di, ci); used.add(ci); }
  });
  desired.forEach((d, di) => {
    if (matchOf.has(di)) return;
    const ci = current.findIndex((c, i) => !used.has(i) && c.toLowerCase() === d.toLowerCase());
    if (ci >= 0) { matchOf.set(di, ci); used.add(ci); }
  });
  const removed = current.map((_, i) => i).filter((i) => !used.has(i));
  const added = desired.map((_, i) => i).filter((i) => !matchOf.has(i));
  if (removed.length === 1 && added.length === 1 && removed[0] === added[0]) matchOf.set(added[0], removed[0]);
  return matchOf;
}

/** The columns a table edit renames: current name, lower-case → its new spelling (a case-only change included). */
export function renamedColumnsOf(current: readonly string[], desired: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [di, ci] of matchColumns(current, desired)) {
    if (desired[di] !== current[ci]) out.set(current[ci].toLowerCase(), desired[di]);
  }
  return out;
}
