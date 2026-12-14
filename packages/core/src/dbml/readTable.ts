/**
 * Read one `.dbml` table file (`<layer>/tables/<schema>/<name>.dbml`, §1.2
 * of the 2.0 tree design) into a {@link SemanticTable}, on its own: a table
 * file needs no other file, so a deleted neighbour never breaks it. A `use`
 * line, a `Ref` or a column `[ref: …]` is blanked out before compiling
 * (offsets kept) and reported: the table still loads, but writes are refused
 * until the line moves to a relationships file. The table's schema is its
 * qualifier (`Table gold.x`), else its schema folder. A nested `records`
 * block (sample rows, D37) that does not read is blanked the same way; one
 * that reads is carried as `sampleData` only when the caller asks.
 *
 * Context fields: a built-in text field reads into `rationale` and every
 * other field into `meta`, from any of its spellings (bare `purpose: '…'`,
 * the older `rationale_purpose`, `meta_owner`, a `meta_json` entry, an
 * `erd_` form), by the precedence `settings.ts` decides for the writer too.
 * A reserved setting (DBML's own, ERD Studio's typed ones, `json`, …) or a
 * multi-word one is never a field; its bytes stay. A column's `not null`,
 * `unique`, `increment` and `default` read into `meta.dbml`, as Import DBML
 * keeps them (`nativeColumnSettings.ts`). `fieldSpellings` lists every
 * spelling found, for `doctor`.
 */

import type { ColumnDef, SemanticTable, TableWithSampleData } from '../types/semantic.js';
import type { DbmlFieldSpelling, DbmlProblem, DbmlTableReading } from '../types/dbmlStorage.js';
import {
  DBML_DEFAULT_SCHEMA,
  DBML_RICH_COLUMN_PROPERTIES,
  DBML_RICH_PLACEHOLDER_COLUMN,
  DBML_RICH_PLACEHOLDER_PROPERTY,
  DBML_RICH_TABLE_PROPERTIES,
  bareDbmlProperty,
} from '../dbmlRichProperties.js';
import { dbmlName, dbmlString } from '../dbmlText.js';
import { nativeColumnEntries, withNativeColumnEntries } from './nativeColumnSettings.js';
import type { FieldScope } from '../fields.js';
import {
  columnNodesOf,
  isOldSpelling,
  metaPlacement,
  metadataBlocksOf,
  resolveFieldSettings,
  settersOf,
  settingNames,
  type FieldSettings,
  type MetadataBlock,
  type MetaSpelling,
} from './settings.js';
import { findConflictMarkers } from '../mergeConflict.js';
import { DBML_QUOTE_HINT, DBML_TABLE_QUOTE_HINT_CODES, classifyDbmlTableError, type DbmlTableStructureRule } from '../domain.js';
import type { DbmlMetadataTarget, TableLoadError } from '../types/semantic.js';
import type { DbmlParserModule } from './parserModule.js';
import { dbmlMessageSanitiser, mayHoldRecords, messageSourceOf, parserStoppedMessage, type DbmlMessageSanitiser } from './diagnosticText.js';
import { recordsBlocksOf, recordsSpansOf, recordsUnreadableMessage, sampleDataOf, type RecordsSpan } from './records.js';
import {
  PINNED_PARSER,
  attributeName,
  attributeRemovalSpans,
  blankSpans,
  compileOne,
  elementType,
  isUseDeclaration,
  lineAt,
  lineStartOf,
  plainNames,
  propertyText,
  stripBom,
  topLevel,
  type AstNode,
  type CompiledFile,
  type ParserDiagnostic,
} from './parser.js';

/** Top-level elements a table file may hold besides its one Table (D25: `Metadata` blocks a person wrote). */
const ALLOWED_ELEMENTS: ReadonlySet<string> = new Set(['table', 'enum', 'metadata']);

type Failure = Extract<DbmlTableReading, { ok: false }>;

function failure(
  message: string,
  error: { dbmlCode?: number; rule?: DbmlTableStructureRule; line?: number; column?: number; mergeConflict?: boolean; target?: DbmlMetadataTarget; noTable?: boolean },
): Failure {
  const classified: TableLoadError & { column?: number } = classifyDbmlTableError(error);
  return { ok: false, error: { ...classified, message } };
}

/**
 * The failure for a parser diagnostic, with the quote hint for an unquoted
 * table or column value. Its text goes through the sanitiser (D37): a
 * diagnostic in a `records` block, or one that may quote a value, gets fixed
 * words (and no hint); the code, line and column stay, so the error's kind
 * does not change.
 */
function diagnosticFailure(d: ParserDiagnostic, sanitise: DbmlMessageSanitiser): Failure {
  const message = sanitise(d.message, d.start);
  const hint = message === d.message && DBML_TABLE_QUOTE_HINT_CODES.has(String(d.code)) ? ` ${DBML_QUOTE_HINT}` : '';
  return failure(`Line ${d.line}, column ${d.column}: ${message} [${d.code}].${hint}`, {
    dbmlCode: d.code, line: d.line, column: d.column,
  });
}

/** The Ref line a column `[ref: <op> <target>]` stands for, as the writer would write it (FK end marked, D18). */
function refLineFor(tableRef: string, column: string, attribute: AstNode, text: string): string | undefined {
  const value = attribute.value;
  if (value?.kind !== '<prefix-expression>' || typeof value.op?.value !== 'string' || !value.expression) return undefined;
  const op = value.op.value.replace(/\?/g, '');
  const target = text.slice(value.expression.start, value.expression.end).trim();
  const own = `${tableRef}.${dbmlName(column)}`;
  switch (op) {
    case '>': return `Ref: ${own} >? ${target}`;
    case '<': return `Ref: ${target} >? ${own}`;
    case '-': return `Ref: ${target} ?- ${own}`;
    case '<>': return `Ref: ${own} <>? ${target}`;
    default: return undefined;
  }
}

const isTrue = (value: string | undefined): boolean => value !== undefined && value.trim().toLowerCase() === 'true';

const ADDITIVE_TYPES: ReadonlySet<string> = new Set(['additive', 'semi-additive', 'non-additive']);

/** A setting map as text: every name as written (`raw`), and `erd_<x>` folded over `<x>` (`typed`); each 11.0 typed value reported once. */
interface Properties {
  /** Every readable setting by its name as written (lower-case), in DBML's order. */
  raw: Map<string, string>;
  /** ERD Studio's typed settings: the name without `erd_`, an `erd_` spelling winning. */
  typed: Map<string, string>;
}

function readProperties(
  metadata: unknown,
  text: string,
  where: string,
  problems: DbmlProblem[],
): Properties {
  const raw = new Map<string, string>();
  const typed = new Map<string, string>();
  const prefixed = new Set<string>();
  if (!metadata || typeof metadata !== 'object') return { raw, typed };
  for (const [key, value] of Object.entries(metadata as Record<string, unknown>)) {
    const read = propertyText(value, text);
    if (!read) continue;
    if (read.typed) {
      const token = (value as AstNode)?.token;
      const offset = typeof token?.start?.offset === 'number' ? token.start.offset : undefined;
      problems.push({
        code: 'unquotedValue',
        severity: 'warning',
        ...(offset !== undefined ? { line: lineAt(text, offset) } : {}),
        message: `${where}: \`${key}: ${read.text}\` reads only in DBML 11+; quote it, as in \`${key}: '${read.text}'\`, so DBML 9 and 10 tools can read the file`,
      });
    }
    raw.set(key, read.text);
    const bare = bareDbmlProperty(key);
    const isPrefixed = bare !== key;
    if (!isPrefixed && prefixed.has(bare)) continue;
    if (isPrefixed) prefixed.add(bare);
    typed.set(bare, read.text);
  }
  return { raw, typed };
}

/**
 * The context fields of the table or a column (`rationale` and `meta`),
 * read from its settings by the spelling rules (`settings.ts`). The names
 * come from the file's own setters (`names`, inline then block entries) and
 * the values from what DBML read (a block's entry over the inline one).
 */
function readFields(
  props: Properties,
  names: readonly string[],
  scope: FieldScope,
  owner: string,
  where: string,
  problems: DbmlProblem[],
  spellings: DbmlFieldSpelling[],
): FieldSettings {
  const ordered = [...names.filter((n) => props.raw.has(n)), ...[...props.raw.keys()].filter((n) => !names.includes(n))];
  const fields = resolveFieldSettings(ordered.map((name) => ({ name, text: props.raw.get(name)! })), scope);
  if (fields.json && !fields.json.valid) {
    problems.push({ code: 'metaJson', severity: 'warning', message: `${where}: meta_json is not a JSON object; it is kept as the text of meta "json"` });
  }
  const placement = new Map<string, MetaSpelling>(metaPlacement(fields.meta, scope).map((p) => [p.key, p.spelling]));
  for (const { value, ...entry } of fields.spellings) {
    spellings.push({ owner, ...entry, old: isOldSpelling({ ...entry, value }, placement, scope) });
  }
  return fields;
}

function noteText(value: unknown): string {
  if (typeof value === 'string') return value;
  return value && typeof value === 'object' && typeof (value as AstNode).value === 'string' ? (value as AstNode).value : '';
}

/** Options for {@link parseTableDbml}. */
export interface ParseTableDbmlOptions {
  /**
   * The file's schema folder as listed (`S` of `<layer>/tables/<S>/<n>.dbml`):
   * the schema of an unqualified Table. A qualifier that differs from it
   * (`schemaFolderMismatch`) and an unqualified Table (`unqualifiedTable`)
   * are warned about. Without it, the schema is the qualifier alone.
   */
  schemaFolder?: string;
  /**
   * Attach the table's sample rows (D37: its nested `records` block) as the
   * enumerable `sampleData` of the table (`tableSampleDataOf`): at most
   * `SAMPLE_ROWS_LIMIT` rows, each value as written, with the total row
   * count. Default false: the reading is exactly what it was without rows.
   * Never set for `records ()`, a block with no row, or a block that does
   * not read (`recordsUnreadable`).
   */
  sampleData?: boolean;
}

/**
 * Read a `.dbml` table file. `fileStem` is the file name without `.dbml`,
 * as the directory listing spells it; the Table's declared name must equal
 * it but for case (D2), and is the table's name. The schema is the Table's
 * qualifier (`Table gold.x`), else `options.schemaFolder`; an old
 * `[schema: '…']` property is never read as the schema (`schemaProperty`
 * when it says something else; its bytes stay).
 *
 * Never throws for bad DBML: a file that cannot be read comes back as
 * `{ ok: false }` with the `TableLoadError` the canvas shows and a message
 * for logs. `parser` is the pinned DBML parser unless a test passes another.
 *
 * Sample rows (D37): a nested `records` block that does not read (every
 * syntax error, and at least one error, inside a block) does not hide the
 * table. The file is read with its blocks blanked (offsets kept): the table
 * loads without its rows, not writable, with a `recordsUnreadable` warning
 * naming the block's line. A block open to the end of the file, whose
 * blanking leaves the Table unclosed, still makes the file unreadable.
 */
export function parseTableDbml(
  rawText: string,
  fileStem: string,
  options: ParseTableDbmlOptions = {},
  parser: DbmlParserModule = PINNED_PARSER,
): DbmlTableReading {
  return readTableFile(rawText, fileStem, options, parser).reading;
}

/**
 * The context-field settings of a table file as the reader read them: the
 * table's, and each column's in the order of `reading.table.columns`. For
 * the table writer only (internal), so an edit changes the very setting a
 * value was read from.
 */
export interface TableFieldSettings {
  table: FieldSettings;
  columns: FieldSettings[];
}

/** {@link parseTableDbml}, with the settings each field was read from (internal: the table writer's). */
export function readTableFile(
  rawText: string,
  fileStem: string,
  options: ParseTableDbmlOptions = {},
  parser: DbmlParserModule = PINNED_PARSER,
): { reading: DbmlTableReading; fields?: TableFieldSettings } {
  const reading = (r: DbmlTableReading): { reading: DbmlTableReading } => ({ reading: r });
  const text = stripBom(rawText);
  if (text.trim() === '') {
    // A file just started (Explorer's New File, an assistant that writes it later) declares no
    // Table yet: the same as one holding only comments, so the message says to write one (#416).
    return reading(failure(`${fileStem}.dbml is empty: it declares no Table`, { rule: 'notOneTable', noTable: true }));
  }
  let first;
  try {
    first = compileOne(text, parser);
  } catch (err) {
    return reading(failure(parserStoppedMessage(err, text), { dbmlCode: 1000, line: 1, column: 1 }));
  }
  // Built only when a diagnostic is reported: a file that reads never pays for it.
  const sanitise: DbmlMessageSanitiser = (message, offset) => dbmlMessageSanitiser(text, parser)(message, offset);
  const syntax = first.errors.filter((d) => d.errorClass === 'syntax');
  if (first.errors.length > 0) {
    const conflict = findConflictMarkers(text);
    if (conflict !== null) {
      return reading(failure(`${fileStem}.dbml has unresolved git merge conflicts (first at line ${conflict})`, { mergeConflict: true, line: conflict }));
    }
  }
  // A nested `records` block that does not read (D37): every syntax error, and at least one error, in a
  // block. The table loads without its rows and read-only, when the file reads with its blocks blanked.
  if (first.errors.length > 0) {
    const broken = brokenRecordsBlocks(text, first.errors, parser);
    if (broken) {
      const read = readWithoutRecords(text, fileStem, options, parser, broken, sanitise);
      if (read) return read;
    }
  }
  if (syntax.length > 0) return reading(diagnosticFailure(syntax[0], sanitise));
  return readCompiled(text, fileStem, options, parser, first, sanitise, []);
}

/** The nested `records` blocks to blank in a file whose errors all lie in them, and the line of each block an error lies in. */
interface BrokenRecords {
  blanks: Array<{ start: number; end: number }>;
  lines: number[];
}

/**
 * The broken-block case (D37, §3.2 of the sample-rows plan): undefined
 * unless every syntax error, and at least one error of any class, lies
 * inside a nested block's span (from the keyword to its `}`, or to the end
 * of the file when it is not closed). Every nested block is blanked then
 * (both of two blocks); the lines are the blocks an error lies in.
 */
function brokenRecordsBlocks(text: string, errors: readonly ParserDiagnostic[], parser: DbmlParserModule): BrokenRecords | undefined {
  if (!mayHoldRecords(text)) return undefined;
  const nested = recordsSpansOf(text, parser).filter((s) => s.nested);
  if (nested.length === 0) return undefined;
  const spanOf = (d: ParserDiagnostic): RecordsSpan | undefined => nested.find((s) => d.start >= s.start
    && (d.start < s.end || (d.start === s.end && s.end === text.length)));
  if (errors.some((d) => d.errorClass === 'syntax' && spanOf(d) === undefined)) return undefined;
  const hit = new Set(errors.map(spanOf).filter((s): s is RecordsSpan => s !== undefined));
  if (hit.size === 0) return undefined;
  return {
    blanks: nested.map((s) => ({ start: s.start, end: s.end })),
    lines: nested.filter((s) => hit.has(s)).map((s) => s.line),
  };
}

/**
 * The file read with its nested blocks blanked: the table without its rows,
 * not writable, and a `recordsUnreadable` warning per block an error lies
 * in (its line only: the parser's text never travels). Undefined when the
 * blanked file still does not read (a block open to the end of the file):
 * the caller then reports the file as it always did.
 */
function readWithoutRecords(
  text: string,
  fileStem: string,
  options: ParseTableDbmlOptions,
  parser: DbmlParserModule,
  broken: BrokenRecords,
  sanitise: DbmlMessageSanitiser,
): { reading: DbmlTableReading; fields?: TableFieldSettings } | undefined {
  let base: CompiledFile;
  try {
    base = compileOne(blankSpans(text, broken.blanks), parser);
  } catch {
    return undefined;
  }
  if (base.errors.some((d) => d.errorClass === 'syntax')) return undefined;
  const read = readCompiled(text, fileStem, options, parser, base, sanitise, broken.blanks);
  if (!read.reading.ok) return undefined;
  read.reading.writable = false;
  for (const line of broken.lines) {
    read.reading.problems.push({ code: 'recordsUnreadable', severity: 'warning', line, message: recordsUnreadableMessage(line) });
  }
  return read;
}

/**
 * The reader after the compile: structure, blanking, the second compile and
 * the mapping. `first` is the compile of `text` with `preBlanks` (the
 * nested blocks of the broken-block case) already blanked; offsets are
 * `text`'s either way.
 */
function readCompiled(
  text: string,
  fileStem: string,
  options: ParseTableDbmlOptions,
  parser: DbmlParserModule,
  first: CompiledFile,
  sanitise: DbmlMessageSanitiser,
  preBlanks: ReadonlyArray<{ start: number; end: number }>,
): { reading: DbmlTableReading; fields?: TableFieldSettings } {
  const reading = (r: DbmlTableReading): { reading: DbmlTableReading } => ({ reading: r });
  // Structure (§2.2): exactly one Table, named as the file, and nothing a table file may not hold.
  const problems: DbmlProblem[] = [];
  const blanks: Array<{ start: number; end: number }> = [];
  const tables: AstNode[] = [];
  let writable = true;
  for (const node of topLevel(first.ast)) {
    if (isUseDeclaration(node)) {
      blanks.push({ start: node.start, end: node.end });
      writable = false;
      problems.push({
        code: 'useInTableFile', severity: 'warning', line: lineAt(text, node.start),
        message: `A table file needs no other file: remove \`${messageSourceOf(text, node)}\`. ERD Studio will not edit the file until it is gone.`,
      });
      continue;
    }
    const type = elementType(node)?.toLowerCase();
    if (type === 'ref') {
      blanks.push({ start: node.start, end: node.end });
      writable = false;
      problems.push({
        code: 'refInTableFile', severity: 'warning', line: lineAt(text, node.start),
        message: `Relationships live in a relationships file (<layer>/relationships/): move \`${messageSourceOf(text, node)}\` there. It is not drawn from here, and ERD Studio will not edit the file until it is moved.`,
      });
      continue;
    }
    if (type === 'table') tables.push(node);
    if (type === undefined || !ALLOWED_ELEMENTS.has(type)) {
      const line = lineAt(text, node.start);
      return reading(failure(
        type === 'records'
          // Sample rows (D37) go inside the Table, as `records (column, …) {`.
          ? `Line ${line}: a table file keeps its sample data inside its Table. Move this Records block into the Table and write its header as records (column, …), without the table name.`
          : `Line ${line}: a table file holds one Table and no ${elementType(node) ?? 'other'} block; move it out of ${fileStem}.dbml`,
        { rule: 'unsupportedElement', line, column: node.start - lineStartOf(text, node.start) + 1 },
      ));
    }
  }
  if (tables.length !== 1) {
    const at = tables[1] ?? undefined;
    const line = at ? lineAt(text, at.start) : undefined;
    return reading(failure(
      tables.length === 0 ? `${fileStem}.dbml declares no Table` : `${fileStem}.dbml declares ${tables.length} Tables; a table file holds exactly one`,
      { rule: 'notOneTable', ...(line !== undefined ? { line } : {}), ...(tables.length === 0 ? { noTable: true } : {}) },
    ));
  }
  const tableNode = tables[0];
  const nameParts = plainNames(tableNode.name);
  if (!nameParts || nameParts.length === 0 || nameParts.length > 2) {
    return reading(failure(`${fileStem}.dbml: the Table's name is not a table name`, { rule: 'nameMismatch', line: lineAt(text, tableNode.start) }));
  }
  const declaredName = nameParts[nameParts.length - 1];
  if (declaredName.toLowerCase() !== fileStem.toLowerCase()) {
    return reading(failure(
      `${fileStem}.dbml declares Table ${declaredName}; name the Table as its file (or rename the file)`,
      { rule: 'nameMismatch', line: lineAt(text, tableNode.start) },
    ));
  }
  const qualifier = nameParts.length === 2 ? nameParts[0] : undefined;
  const declaredReference = nameParts.map(dbmlName).join('.');
  const schemaFolder = options.schemaFolder;
  if (schemaFolder !== undefined) {
    const line = lineAt(text, tableNode.start);
    if (qualifier !== undefined && qualifier !== schemaFolder) {
      problems.push({
        code: 'schemaFolderMismatch', severity: 'warning', line,
        message: `${fileStem}.dbml declares \`Table ${declaredReference}\` but sits in tables/${schemaFolder}/; move the file or change the qualifier: other DBML tools resolve use lines by the qualifier.`,
      });
    } else if (qualifier === undefined && schemaFolder !== DBML_DEFAULT_SCHEMA) {
      // DBML already reads an unqualified table as `public.<n>`, which is what `tables/public/` means.
      problems.push({
        code: 'unqualifiedTable', severity: 'warning', line,
        message: `write \`Table ${dbmlName(schemaFolder)}.${dbmlName(declaredName)}\`: other DBML tools read an unqualified table as \`public.${dbmlName(declaredName)}\`.`,
      });
    }
  }
  const aliasParts = plainNames(tableNode.alias);
  const dbmlAlias = aliasParts && aliasParts.length === 1 ? aliasParts[0] : undefined;

  // Inline `[ref: …]` settings on columns: blanked, each with the Ref line to write instead.
  const body: AstNode[] = Array.isArray(tableNode.body?.body) ? tableNode.body.body : [];
  for (const field of body) {
    if (field?.kind !== '<function-application>') continue;
    const columnName = plainNames(field.callee)?.[0];
    const args: AstNode[] = Array.isArray(field.args) ? field.args : [];
    const settings = args.length > 0 && args[args.length - 1]?.kind === '<list-expression>' ? args[args.length - 1] : undefined;
    if (!settings || columnName === undefined) continue;
    const elements: AstNode[] = Array.isArray(settings.elementList) ? settings.elementList : [];
    const remove = new Set<number>();
    elements.forEach((attribute, i) => {
      if (attribute?.kind !== '<attribute>' || attributeName(attribute) !== 'ref') return;
      remove.add(i);
      const line = refLineFor(declaredReference, columnName, attribute, text);
      problems.push({
        code: 'inlineRefInTableFile', severity: 'warning', line: lineAt(text, attribute.start),
        message: line
          ? `Move \`${messageSourceOf(text, attribute)}\` on ${declaredName}.${columnName} to a relationships file (<layer>/relationships/) as \`${line}\`, then remove it here. It is not drawn from here, and ERD Studio will not edit the file until it is moved.`
          : `Move \`${messageSourceOf(text, attribute)}\` on ${declaredName}.${columnName} to a relationships file (<layer>/relationships/) as a Ref line, then remove it here.`,
      });
    });
    if (remove.size > 0) {
      blanks.push(...attributeRemovalSpans(settings, remove));
      writable = false;
    }
  }

  let compiled = first;
  if (blanks.length > 0) {
    try {
      compiled = compileOne(blankSpans(text, [...preBlanks, ...blanks]), parser);
    } catch (err) {
      return reading(failure(parserStoppedMessage(err, text), { dbmlCode: 1000, line: 1, column: 1 }));
    }
  }
  if (compiled.errors.length > 0) {
    const errors = [...compiled.errors].sort((a, b) => a.start - b.start);
    const firstError = errors.find((d) => d.errorClass === 'syntax') ?? errors[0];
    if (firstError.errorClass === 'binding') {
      // A Metadata block whose table or column the file does not declare (D25).
      const block = topLevel(compiled.ast).find((n) => elementType(n)?.toLowerCase() === 'metadata'
        && n.start <= firstError.start && firstError.start < n.end);
      if (block) {
        const kind = String(block.targetKind?.value ?? '').toLowerCase();
        const parts = plainNames(block.name) ?? [];
        const element: 'table' | 'column' = kind === 'column' || (kind === '' && parts.length > 1) ? 'column' : 'table';
        const name = parts.length > 0 ? parts[parts.length - 1] : '';
        const line = lineAt(text, block.start);
        return reading(failure(
          `A Metadata block on line ${line} targets ${element} '${name}', which this table does not have; rename or remove the block`,
          { rule: 'metadataTarget', line, column: block.start - lineStartOf(text, block.start) + 1, target: { element, name } },
        ));
      }
    }
    return reading(diagnosticFailure(firstError, sanitise));
  }

  const db = compiled.rawDb();
  const rawTable = Array.isArray(db?.tables) ? (db!.tables[0] as AstNode | undefined) : undefined;
  if (!rawTable) {
    // The file's text declares one Table (above), so this is not a file with no Table (#416).
    return reading(failure(`${fileStem}.dbml declares no Table`, { rule: 'notOneTable' }));
  }
  // The setters come from the file as compiled (its blanked lines gone), named as DBML names them.
  const compiledTable = topLevel(compiled.ast).find((n) => elementType(n)?.toLowerCase() === 'table') ?? tableNode;
  const spellings: DbmlFieldSpelling[] = [];
  const { table, fields } = mapTable(rawTable, declaredName, qualifier ?? schemaFolder, text, problems, schemaPropertyLine(tableNode, text), {
    tableNode: compiledTable,
    blocks: metadataBlocksOf(compiled.ast, declaredName, dbmlAlias),
    spellings,
  });
  if (options.sampleData === true && preBlanks.length === 0) {
    // The Table's one nested block (a second is a parser error), read from the source by token.
    const block = recordsBlocksOf(compiled.ast).find((b) => b.nested);
    const rawFields: AstNode[] = Array.isArray(rawTable.fields) ? rawTable.fields : [];
    const data = block ? sampleDataOf(text, block, rawFields.map((f) => (typeof f?.name === 'string' ? f.name : ''))) : undefined;
    if (data) (table as TableWithSampleData).sampleData = data;
  }
  return {
    reading: {
      ok: true,
      table,
      declaredName,
      declaredReference,
      ...(dbmlAlias !== undefined ? { alias: dbmlAlias } : {}),
      schemaQualified: qualifier !== undefined,
      writable,
      problems,
      ...(spellings.length > 0 ? { fieldSpellings: spellings } : {}),
    },
    fields,
  };
}

/** The line of the Table's `[schema: …]` setting (any `erd_` prefix), else the Table's own line. */
function schemaPropertyLine(tableNode: AstNode, text: string): number {
  const list = tableNode.attributeList;
  const elements: AstNode[] = Array.isArray(list?.elementList) ? list.elementList : [];
  const setting = elements.find((a) => a?.kind === '<attribute>' && bareDbmlProperty(attributeName(a)) === DBML_RICH_TABLE_PROPERTIES.schema);
  return lineAt(text, (setting ?? tableNode).start);
}

/** Where the table's settings are set in the file: what the context fields are read by. */
interface SettingSources {
  tableNode: AstNode;
  blocks: readonly MetadataBlock[];
  /** Filled with every field spelling found. */
  spellings: DbmlFieldSpelling[];
}

/**
 * The raw Table as a {@link SemanticTable}, the way `yamlToTable` normalises
 * a model file (§2.2 field mapping). `schema` is the effective schema (the
 * qualifier, else the schema folder); an old `[schema: …]` property is read
 * only to warn when it says something else. Context fields (`rationale`,
 * `meta`) are read by the spelling rules of `settings.ts`.
 */
function mapTable(
  raw: AstNode,
  name: string,
  schema: string | undefined,
  text: string,
  problems: DbmlProblem[],
  schemaLine: number,
  sources: SettingSources,
): { table: SemanticTable; fields: TableFieldSettings } {
  const props = readProperties(raw.metadata, text, `Table ${name}`, problems);
  const table: SemanticTable = { name };
  const schemaProperty = props.typed.get(DBML_RICH_TABLE_PROPERTIES.schema);
  if (schemaProperty !== undefined && schemaProperty !== schema) {
    problems.push({
      code: 'schemaProperty', severity: 'warning', line: schemaLine,
      message: `the schema is the Table's qualifier; remove \`[schema: ${dbmlString(schemaProperty)}]\`.`,
    });
  }
  const alias = props.typed.get(DBML_RICH_TABLE_PROPERTIES.alias)?.trim();
  const description = noteText(raw.note);
  const grain = props.typed.get(DBML_RICH_TABLE_PROPERTIES.grain);
  const role = props.typed.get(DBML_RICH_TABLE_PROPERTIES.role);
  if (schema) table.schema = schema;
  if (alias) table.alias = alias;
  if (description) table.description = description;
  if (grain) table.grain = grain;
  if (role) table.modelRole = role as SemanticTable['modelRole'];

  const tableFields = readFields(
    props, settingNames(settersOf(sources.tableNode.attributeList, sources.blocks)), 'table', '', `Table ${name}`, problems, sources.spellings,
  );
  if (Object.keys(tableFields.rationale).length > 0) table.rationale = { ...tableFields.rationale };
  if (tableFields.meta) table.meta = tableFields.meta;

  // A composite primary key is an `indexes { (a, b) [pk] }` line.
  const indexPk = new Set<string>();
  for (const index of Array.isArray(raw.indexes) ? raw.indexes : []) {
    if (!index?.pk) continue;
    for (const c of Array.isArray(index.columns) ? index.columns : []) {
      if (c?.type === 'column' && typeof c.value === 'string') indexPk.add(c.value.toLowerCase());
    }
  }

  const columnNodes = columnNodesOf(sources.tableNode);
  const columns: ColumnDef[] = [];
  const columnFields: FieldSettings[] = [];
  const rawFields: AstNode[] = Array.isArray(raw.fields) ? raw.fields : [];
  rawFields.forEach((field, i) => {
    const fieldName = typeof field?.name === 'string' ? field.name : '';
    const where = `${name}.${fieldName}`;
    const fieldProps = readProperties(field?.metadata, text, where, problems);
    if (fieldName === DBML_RICH_PLACEHOLDER_COLUMN && fieldProps.typed.has(DBML_RICH_PLACEHOLDER_PROPERTY)) return;
    const column: ColumnDef = {
      name: fieldName,
      dataType: typeof field?.type?.type_name === 'string' ? field.type.type_name : '',
      description: noteText(field?.note),
    };
    if (field?.pk === true || indexPk.has(fieldName.toLowerCase())) column.isPrimaryKey = true;
    if (isTrue(fieldProps.typed.get(DBML_RICH_COLUMN_PROPERTIES.foreignKey))) column.isForeignKey = true;
    if (isTrue(fieldProps.typed.get(DBML_RICH_COLUMN_PROPERTIES.naturalKey))) column.isNaturalKey = true;
    const scd = fieldProps.typed.get(DBML_RICH_COLUMN_PROPERTIES.scdType);
    if (scd !== undefined && scd.trim() !== '') {
      const scdType = Number(scd);
      if (scdType === 0 || scdType === 1 || scdType === 2) column.scdType = scdType;
    }
    const additive = fieldProps.typed.get(DBML_RICH_COLUMN_PROPERTIES.additiveType);
    if (additive !== undefined && ADDITIVE_TYPES.has(additive)) column.additiveType = additive as ColumnDef['additiveType'];
    // The column's line in the file: the same place, else the same name.
    const node = columnNodes[i]?.name.toLowerCase() === fieldName.toLowerCase()
      ? columnNodes[i]
      : columnNodes.find((c) => c.name.toLowerCase() === fieldName.toLowerCase());
    const names = node ? settingNames(settersOf(node.settings, sources.blocks, node.name)) : [];
    const fields = readFields(fieldProps, names, 'column', fieldName, where, problems, sources.spellings);
    // DBML's own `not null`, `unique`, `increment` and `default` are `meta.dbml` (nativeColumnSettings.ts).
    const meta = withNativeColumnEntries(fields.meta, nativeColumnEntries(field));
    if (meta) column.meta = meta;
    columns.push(column);
    columnFields.push(fields);
  });
  table.columns = columns;
  return { table, fields: { table: tableFields, columns: columnFields } };
}
