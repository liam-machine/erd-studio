/**
 * The relationships-file writer (§2.3 and §4.5 of the native DBML storage
 * spec, §1.3 of the 2.0 tree design): `<layer>/relationships/<f>.dbml`, one
 * Ref line per relationship unit, kept sorted, with a `use` line for every
 * table a Ref names, its ends spelled as the table declares itself
 * (`sap.afih.(MANDT, EQUNR)`).
 *
 * Only the owners an edit lists are touched. A Ref that is the same as
 * before keeps its bytes (its `?` marks, `[delete: cascade]` and trailing
 * comment included); one whose cardinality or role changed is rewritten in
 * place with its settings and comment kept; one an end of which was
 * renamed (the table, or a column the edit renames) is re-spelled in place,
 * only the renamed names changing (a table moved to another schema is
 * re-spelled the same way); one that is gone is cut, and a new one is
 * inserted at its sorted place. `use` lines are maintained only for the
 * tables this edit touches, so hand-added or missing lines for other tables
 * stay as they are (Law 1); a line naming a table whose path changed is
 * rewritten (or, for a deleted table, cut) even when no Ref here names it.
 * The file is never deleted (D15).
 */

import type { Cardinality, Relationship, TableRelationship } from '../types/semantic.js';
import type { DbmlStoredRef } from '../types/dbmlStorage.js';
import { DBML_RELATIONSHIPS_FILE_HEADER, pendingRefLine } from '../dbmlRichProperties.js';
import { dbmlName } from '../dbmlText.js';
import { canonicalRelationship } from '../relationships.js';
import { reverseBareOneToOne } from '../dbmlAttach.js';
import { classifySemanticFile, dirnamePosix, normalisePosix, relativePosix, resolvePosix } from '../storage.js';
import { tableIdKey, tableIdOfPath } from '../tableIdentity.js';
import { DbmlEditRefused } from './errors.js';
import type { DbmlParserModule } from './parserModule.js';
import {
  PINNED_PARSER,
  elementType,
  isUseDeclaration,
  lineStartOf,
  parseSyntax,
  nameFragments,
  plainNames,
  stripBom,
  topLevel,
  type AstNode,
} from './parser.js';
import { readRelationshipsParsed } from './readRelationships.js';
import { applyTextEdits, applyTextEditsTracked, attachedStart, closeCutGaps, cutEdit, eolOf, headerEnd, leadingCommentEnd, lineEndOf, nextLineStart, refuseOverlaps, type TextEdit } from './splice.js';

/** One relationship unit: a Ref line (a composite is one unit), canonical (`from` is the foreign-key table). */
export interface RefUnit {
  from: string;
  to: string;
  fromColumns: string[];
  toColumns: string[];
  cardinality: Cardinality;
  role?: string;
}

/** A table as a writer resolves it AFTER the edit being written. */
export interface DbmlResolvedTable {
  /** The real spelling of its name. */
  name: string;
  /** How Ref ends and `use` specifiers spell it: `x`, or `gold.x` for a schema-qualified Table. */
  reference: string;
  /** A column's real spelling, or undefined when the table has no such column. */
  columns(column: string): string | undefined;
  /** Its file, posix, relative to the semantic dir. */
  path: string;
  storage: 'yaml' | 'dbml';
  /**
   * Its primary-key columns (any case). Given for both ends, a bare `-` Ref in
   * the file is oriented by keys exactly as `attachRelationships` reads it
   * (§2.3, the shared `reverseBareOneToOne`). Without it the writer tries
   * both orientations against the desired units, so a Ref that is not
   * changing keeps its bytes either way.
   */
  primaryKey?: readonly string[];
}

/**
 * A table as a Ref end or a `use` specifier of a relationships file writes
 * it, for {@link RelationshipsFileEdit.identify}.
 */
export interface DbmlTableText {
  /** The table part as written (its schema qualifier removed). */
  name: string;
  /** The schema qualifier as written; absent for an unqualified one. */
  qualifier?: string;
  /**
   * The table file the file's own `use` line for this spelling imports
   * (the line whose specifier writes the same qualifier and name, without
   * case; for a specifier, its own line), resolved, posix, relative to the
   * semantic dir. Absent when no `use` line names it.
   */
  path?: string;
  /**
   * Set instead of `path` when the file's `use` lines give this spelling to
   * two or more different table files (no one line is the end's own): each,
   * resolved, in line order, with the end's columns (`columns`), so the
   * table that has them can be told (`DbmlRefEndHint.usePaths`).
   */
  paths?: readonly string[];
  /** The Ref end's columns as written, given with `paths`. */
  columns?: readonly string[];
}

/** What {@link editRelationshipsDbml} changes in one relationships file. */
export interface RelationshipsFileEdit {
  /** The file, posix, relative to the semantic dir (`use` paths are relative to it). */
  filePath: string;
  /**
   * Owners whose complete list for THIS file this edit sets, keyed
   * lower-case by their name after the edit (a key that is a renamed
   * owner's old name, or another spelling `resolve` maps, is read through
   * `renamedOwners` and `resolve` too). `null` drops every Ref it owns here.
   * Owners not listed keep their Refs byte for byte, apart from a Ref a
   * listed owner's list describes from the other end (a `one-to-many`
   * record), which is matched like the owner's own.
   */
  owners: ReadonlyMap<string, { name: string; relationships: readonly TableRelationship[] } | null>;
  /** Table renames done in this edit: old lower-case name → new name (Refs naming them are re-spelled). */
  renamedOwners?: ReadonlyMap<string, string>;
  /**
   * Column renames done in this edit: a table's name (after the edit, any
   * case) → its old column name, lower-case → the new name. A Ref naming a
   * renamed column is the same Ref as before: only the column's spelling
   * changes, so its settings, comments, block form and operator keep their bytes.
   */
  renamedColumns?: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /**
   * Tables whose path changed in this edit (rename, move, delete), lower-case:
   * their `use` lines are re-resolved, a line no Ref needs included
   * (rewritten while the table has a file, else cut).
   */
  pathChanged?: ReadonlySet<string>;
  /**
   * Tables this edit moves to another schema (their qualifier changes),
   * lower-case, named as after the edit: every Ref end naming one is
   * re-spelled with its new reference, and its `use` line rewritten.
   */
  requalified?: ReadonlySet<string>;
  /** A table as it is AFTER this edit; undefined when it has no file. */
  resolve(name: string): DbmlResolvedTable | undefined;
  /**
   * Which table a Ref end or a `use` specifier in the file names, BEFORE
   * this edit, as the key every other field of this edit uses for it: a
   * library reference such as `ccc.addresse` while two tables share the
   * name `addresse`. `renamedOwners` maps it to the key after the edit, and
   * `owners`, `pathChanged`, `requalified`, `resolve` and the relationships'
   * ends use the keys after it. Given the end's name, its qualifier and the
   * file its own `use` line imports, so two tables of one name in different
   * schema folders are told apart and an edit of one never re-spells, cuts
   * or rewrites the other's Refs and `use` lines. Undefined: the name as
   * written. Without `identify`, an end is named by its table part as
   * written, as always.
   */
  identify?(table: DbmlTableText): string | undefined;
  /**
   * A new unit that cannot be a live Ref (an end with no `.dbml` table file,
   * a YAML end, or a column the table does not have) is written as a pending
   * line (D27, `// erd-studio pending: Ref …`) instead of being refused.
   * Convert sets it; canvas edits do not.
   */
  writePending?: boolean;
  /**
   * The units stored as pending lines (D27) anywhere in the library before
   * this edit, named as before it. One this edit writes into this file (a
   * planner placed it here, say) stays a pending line while it cannot be
   * live, instead of being refused or written as a Ref that does not compile.
   */
  pendingBefore?: readonly RefUnit[];
  /**
   * Stored Refs whose columns this edit changes (a planner's column-change
   * match: a composite gaining or losing a column, or another column at an
   * end), by the 1-based line the Ref starts on → the desired unit it
   * becomes (ends named as after the edit). Each is rewritten where it is:
   * its settings and trailing comment stay, and so does its operator while
   * its cardinality and role do. Without an entry such a Ref is cut and the
   * unit added at its sorted place.
   */
  columnChanges?: ReadonlyMap<number, RefUnit>;
  /** The DBML parser; the pinned one unless a test passes another. */
  parser?: DbmlParserModule;
}

/**
 * Cuts for whole pending lines (D27, each span a line with its line break):
 * a run of cut lines that leaves a blank line above it and nothing (or
 * another blank line) below takes that blank line too, so removing the last
 * pending lines never leaves a blank line behind.
 */
export function pendingLineCuts(text: string, spans: ReadonlyArray<{ start: number; end: number }>): Array<{ start: number; end: number; text: string }> {
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  const runs: Array<{ start: number; end: number }> = [];
  for (const span of sorted) {
    const last = runs[runs.length - 1];
    if (last && last.end === span.start) last.end = span.end;
    else runs.push({ ...span });
  }
  return runs.map((run) => {
    const rest = text.slice(run.end);
    const blankBelow = rest === '' || /^\r?\n/.test(rest) || /^\s*$/.test(rest);
    const above = text.slice(0, run.start);
    const blankAbove = /\r?\n\r?\n$/.test(above);
    if (blankAbove && blankBelow) return { start: run.start - (above.endsWith('\r\n') ? 2 : 1), end: run.end, text: '' };
    return { start: run.start, end: run.end, text: '' };
  });
}

/** The message for a Ref to a YAML table (D20). */
export const DBML_CONVERT_FIRST_MESSAGE = 'Convert the project to DBML first (ERD Studio: Convert Project to DBML)';

const lower = (s: string): string => s.toLowerCase();

function refuse(file: string, message: string, line?: number): never {
  throw new DbmlEditRefused(file, message, line);
}

/**
 * One blank line between the Refs of different foreign-key tables (W3):
 * Refs are sorted by their foreign-key table, so each table's Refs form a
 * group, and a blank line before each new group makes the file read table
 * by table. Only a line break is ever added, after a Ref whose next Ref (with
 * nothing but comment lines between them) belongs to another table and has
 * no blank line above it; blank lines already there stay. A text that does
 * not read comes back as it is.
 *
 * `added`, when given, is where the Refs this edit added sit in `text`: only
 * a boundary next to one of them gets its blank line. Refs the file already
 * had keep the spacing the user gave them, however they are grouped (#275):
 * a hand-split file need not be sorted by foreign-key table.
 */
export function separateRefGroups(
  text: string,
  eol: string,
  parser: DbmlParserModule = PINNED_PARSER,
  added?: ReadonlyArray<{ start: number; end: number }>,
): string {
  // A syntax parse (no binding): the Ref lines and their operators are all this needs.
  let parsed: ReturnType<typeof parseSyntax>;
  try {
    parsed = parseSyntax(text, parser);
  } catch {
    return text;
  }
  if (parsed.errors.length > 0) return text;
  const refs: Array<{ node: AstNode; owner: string }> = [];
  for (const node of topLevel(parsed.ast)) {
    if (lower(elementType(node) ?? '') !== 'ref') continue;
    const owner = refOwnerTable(node);
    if (owner !== undefined) refs.push({ node, owner });
  }
  const isAdded = (node: AstNode): boolean =>
    added === undefined || added.some((span) => span.start < (node.end as number) && (node.start as number) < span.end);
  const inserts: TextEdit[] = [];
  for (let i = 1; i < refs.length; i++) {
    const before = refs[i - 1];
    const after = refs[i];
    if (lower(before.owner) === lower(after.owner)) continue;
    if (!isAdded(before.node) && !isAdded(after.node)) continue;
    const end = typeof before.node.fullEnd === 'number' ? before.node.fullEnd as number : before.node.end as number;
    const at = nextLineStart(text, Math.max(before.node.start as number, end - 1));
    const gap = text.slice(at, lineStartOf(text, after.node.start));
    if (at > after.node.start || !/^(?:[ \t]*(?:\/\/[^\n]*)?\r?\n)*$/.test(gap)) continue;
    if (/(?:^|\n)[ \t]*\r?\n/.test(gap)) continue;
    inserts.push({ start: at, end: at, text: eol });
  }
  return applyTextEdits(text, inserts);
}

/**
 * The table part of a Ref's foreign-key end, as the reader orients it (§2.3):
 * `>` and `<>` the left end, `<` the right, `-` the end its one `?` marks,
 * else the second. Undefined for a Ref that is not one `a.x <op> b.y`.
 */
function refOwnerTable(node: AstNode): string | undefined {
  const ref = refNodeOf(node);
  const op = ref.application?.callee?.op?.value;
  if (typeof op !== 'string') return undefined;
  const left = endParts(ref.left)?.table;
  const right = endParts(ref.right)?.table;
  if (left === undefined || right === undefined) return undefined;
  const marksRight = op.startsWith('?');
  const marksLeft = op.endsWith('?');
  switch (op.replace(/\?/g, '')) {
    case '>':
    case '<>':
      return left;
    case '<':
      return right;
    case '-':
      return marksLeft && !marksRight ? left : right;
    default:
      return undefined;
  }
}

/** The sort key of a unit (§4.5 step 3). */
export function refUnitSortKey(unit: RefUnit): string {
  return [lower(unit.from), lower(unit.to), unit.fromColumns.map(lower).join(','), unit.toColumns.map(lower).join(',')].join('\u0000');
}

/**
 * Ends and column pairs, without case and in any pair order: what "the same
 * Ref" means apart from cardinality and role. A composite listed with its
 * pairs in another order is the same link (core's `linkKey` is order-free too).
 */
function endsKey(unit: RefUnit): string {
  const pairs = unit.fromColumns.map((c, i) => `${lower(c)}>${lower(unit.toColumns[i] ?? '')}`).sort();
  return [lower(unit.from), lower(unit.to), pairs.join(',')].join('\u0000');
}

function identityKey(unit: RefUnit): string {
  return `${endsKey(unit)}\u0000${unit.cardinality}\u0000${unit.role ?? ''}`;
}

/** Which two column sets a unit joins, either way round (what `[5001]` compares). */
function endpointsKey(unit: RefUnit): string {
  const end = (table: string, columns: string[]): string => `${lower(table)}.${[...columns].map(lower).sort().join(',')}`;
  return [end(unit.from, unit.fromColumns), end(unit.to, unit.toColumns)].sort().join('\u0000');
}

/**
 * An owner's relationships as units: entries sharing a `compositeKey` (and
 * target) are one composite unit, every other entry is its own. Canonical:
 * a `one-to-many` becomes many-to-one from the other end.
 */
export function relationshipUnits(owner: string, relationships: readonly TableRelationship[]): RefUnit[] {
  return relationshipUnitsWithMembers(owner, relationships).map((u) => u.unit);
}

/**
 * {@link relationshipUnits}, each unit with the entries of `relationships`
 * it is made of (a composite's entries share its `compositeKey`), in list
 * order: what a planner needs to hand each relationships file only the
 * units it keeps.
 */
export function relationshipUnitsWithMembers(owner: string, relationships: readonly TableRelationship[]): Array<{ unit: RefUnit; relationships: TableRelationship[] }> {
  const units: Array<{ unit: RefUnit; relationships: TableRelationship[] }> = [];
  const groups = new Map<string, { unit: RefUnit; relationships: TableRelationship[] }>();
  for (const entry of relationships) {
    const rel = canonicalRelationship({ ...entry, fromModel: owner } as Relationship);
    const role = rel.role !== undefined && rel.role !== '' ? rel.role : undefined;
    if (entry.compositeKey) {
      const key = `${lower(rel.fromModel)}\u0000${lower(rel.toModel)}\u0000${entry.compositeKey}`;
      const held = groups.get(key);
      if (held) {
        held.unit.fromColumns.push(rel.fromColumn);
        held.unit.toColumns.push(rel.toColumn);
        held.relationships.push(entry);
        continue;
      }
      const unit: RefUnit = { from: rel.fromModel, to: rel.toModel, fromColumns: [rel.fromColumn], toColumns: [rel.toColumn], cardinality: rel.cardinality, ...(role !== undefined ? { role } : {}) };
      const group = { unit, relationships: [entry] };
      groups.set(key, group);
      units.push(group);
      continue;
    }
    units.push({
      unit: { from: rel.fromModel, to: rel.toModel, fromColumns: [rel.fromColumn], toColumns: [rel.toColumn], cardinality: rel.cardinality, ...(role !== undefined ? { role } : {}) },
      relationships: [entry],
    });
  }
  return units;
}

/** `path` with `.dbml` added when it has none (a `use` path may leave it out). */
function withExtension(path: string): string {
  return path.toLowerCase().endsWith('.dbml') ? path : `${path}.dbml`;
}

/** A `use` path from `fromFile` to `toFile` (both relative to the semantic dir): `./x.dbml`, `../gold/x.dbml`. */
export function usePathBetween(fromFile: string, toFile: string): string {
  const rel = relativePosix(dirnamePosix(fromFile), toFile);
  return rel.startsWith('../') ? rel : `./${rel}`;
}

/** A `use` line in the file. */
interface UseLine {
  node: AstNode;
  importPath: string;
  /** Resolved against the file's folder, relative to the semantic dir. */
  resolved: string;
  stem: string;
  wildcard: boolean;
  /**
   * Selective specifiers: each table's unqualified name, lower-case, its source text, and its
   * name parts as DBML writes a name (`reference`, the form of a table's declared reference);
   * `table` and `qualifier` are its name and schema qualifier as written.
   */
  tables: Array<{ name: string; text: string; reference: string; table: string; qualifier?: string }>;
  /** How many specifiers the line has (tables and other kinds). */
  specifierCount: number;
}

/** The file's `use` lines, resolved against `filePath`'s folder. */
export function useLinesOf(ast: AstNode, text: string, filePath: string): UseLine[] {
  const lines: UseLine[] = [];
  const folder = dirnamePosix(filePath);
  for (const node of topLevel(ast)) {
    if (!isUseDeclaration(node)) continue;
    const importPath = typeof node.importPath?.value === 'string' ? (node.importPath.value as string) : '';
    const segments = importPath.split('/').filter((s) => s !== '');
    const file = segments[segments.length - 1] ?? '';
    const stem = file.toLowerCase().endsWith('.dbml') ? file.slice(0, -'.dbml'.length) : file;
    const list = node.specifiers;
    const wildcard = !list || list.kind === '<wildcard>';
    const tables: UseLine['tables'] = [];
    let specifierCount = 0;
    if (!wildcard && Array.isArray(list.specifiers)) {
      for (const specifier of list.specifiers as AstNode[]) {
        specifierCount++;
        if (lower(String(specifier?.importKind?.value ?? '')) !== 'table') continue;
        const parts = plainNames(specifier.name);
        if (parts && parts.length > 0) {
          tables.push({
            name: lower(parts[parts.length - 1]),
            text: text.slice(specifier.name.start, specifier.name.end),
            reference: parts.map(dbmlName).join('.'),
            table: parts[parts.length - 1],
            ...(parts.length > 1 ? { qualifier: parts[parts.length - 2] } : {}),
          });
        }
      }
    }
    lines.push({ node, importPath, resolved: normalisePosix(resolvePosix(folder, withExtension(importPath))), stem, wildcard, tables, specifierCount });
  }
  return lines;
}

/** Whether a resolved path is a table file (`<layer>/tables/<schema>/<n>.dbml`). */
function inLibrary(resolved: string): boolean {
  return classifySemanticFile(resolved, { tablesDirIsLayer: false }).kind === 'table';
}

/** Whether a resolved path is a relationships file (`<layer>/relationships/<f>.dbml`). */
function isRelationshipsPath(resolved: string): boolean {
  return classifySemanticFile(resolved, { tablesDirIsLayer: false }).kind === 'relationships';
}

/** A Ref's parts in the file: its node, its application (the line with the ends) and its ends. */
interface RefNode {
  node: AstNode;
  application: AstNode | undefined;
  left: AstNode | undefined;
  right: AstNode | undefined;
}

function refNodeOf(node: AstNode): RefNode {
  const body = node.body;
  let application: AstNode | undefined;
  if (body?.kind === '<function-application>') application = body;
  else if (body?.kind === '<block-expression>' && Array.isArray(body.body)) {
    const lines = (body.body as AstNode[]).filter((n) => n?.kind === '<function-application>');
    application = lines.length === 1 ? lines[0] : undefined;
  }
  const callee = application?.callee;
  return {
    node,
    application,
    left: callee?.kind === '<infix-expression>' ? callee.leftExpression : undefined,
    right: callee?.kind === '<infix-expression>' ? callee.rightExpression : undefined,
  };
}

/** The column tokens of a Ref end expression (one, or a composite's list), in order. */
function columnTokens(expr: AstNode | undefined): AstNode[] {
  let last = expr;
  while (last?.kind === '<infix-expression>' && last.op?.value === '.') last = last.rightExpression;
  if (!last) return [];
  const inner = last.kind === '<primary-expression>' && last.expression?.kind === '<tuple-expression>' ? last.expression : last;
  if (inner.kind === '<tuple-expression>') return Array.isArray(inner.elementList) ? (inner.elementList as AstNode[]) : [];
  return [last];
}

/** The table part (qualifier removed), its qualifier and the columns of a Ref end expression. */
function endParts(expr: AstNode | undefined): { table: string; qualifier?: string; columns: string[] } | null {
  const fragments = nameFragments(expr);
  if (!fragments || fragments.length < 2) return null;
  const last = fragments[fragments.length - 1];
  const table = fragments[fragments.length - 2];
  if (typeof table !== 'string') return null;
  const qualifier = fragments.length > 2 ? fragments[fragments.length - 3] : undefined;
  return { table, ...(typeof qualifier === 'string' ? { qualifier } : {}), columns: typeof last === 'string' ? [last] : last };
}

/** One end of a Ref as written (see {@link refEndsDbml}). */
export interface DbmlWrittenRefEnd {
  /** The table part as written, unquoted, without its qualifier. */
  table: string;
  /** The qualifier as written (`gold` in `gold.x.id`), unquoted. */
  qualifier?: string;
  /** The end's columns, unquoted. */
  columns: string[];
  /** The span of the table part (qualifier included), offsets into the text. */
  tableStart: number;
  tableEnd: number;
}

/**
 * Each live Ref of a DBML file with its two ends as written, left then
 * right, and the span of each end's table part, so a tool can re-spell one
 * end's table (`adresse` → `ccc.adresse`) and keep everything else. A Ref
 * whose ends do not read is listed with no ends; a file with a syntax error
 * lists nothing. `start` is the Ref's offset (as `readRelationshipsDbml`
 * reports it) and `line` its 1-based line. Pure.
 */
export function refEndsDbml(text: string, parser: DbmlParserModule = PINNED_PARSER): Array<{ start: number; line: number; ends: DbmlWrittenRefEnd[] }> {
  let ast: AstNode | undefined;
  try {
    // The tree alone (as the reader reads it): no binding, nothing cached.
    ast = parseSyntax(text, parser).ast;
  } catch {
    return [];
  }
  const out: Array<{ start: number; line: number; ends: DbmlWrittenRefEnd[] }> = [];
  for (const node of topLevel(ast)) {
    if (lower(elementType(node) ?? '') !== 'ref') continue;
    const ref = refNodeOf(node);
    const ends: DbmlWrittenRefEnd[] = [];
    for (const side of [ref.left, ref.right]) {
      const parts = endParts(side);
      const tablePart = side?.kind === '<infix-expression>' && side.op?.value === '.' ? side.leftExpression as AstNode | undefined : undefined;
      if (!parts || !tablePart) break;
      ends.push({ ...parts, tableStart: tablePart.start as number, tableEnd: tablePart.end as number });
    }
    let line = 1;
    for (let i = 0; i < (node.start as number); i++) if (text.charCodeAt(i) === 10) line++;
    out.push({ start: node.start as number, line, ends: ends.length === 2 ? ends : [] });
  }
  return out;
}

/**
 * Edit (or, from `null`, create) a relationships file so each listed owner
 * holds exactly its relationships here. Pure; throws
 * {@link DbmlEditRefused} for a file that does not read (syntax error,
 * conflict markers), a unit that joins a column set to itself, two units
 * joining the same column sets, and a new or rewritten unit whose other end
 * is a YAML table (D20).
 */
export function editRelationshipsDbml(oldText: string | null, edit: RelationshipsFileEdit): string {
  return refuseOverlaps(edit.filePath, () => editRelationships(oldText, edit));
}

function editRelationships(oldText: string | null, edit: RelationshipsFileEdit): string {
  const parser = edit.parser ?? PINNED_PARSER;
  const file = edit.filePath;
  const renamed = new Map<string, string>();
  for (const [from, to] of edit.renamedOwners ?? []) renamed.set(lower(from), to);
  /**
   * A name as it reads after the edit: renamed, then resolved (an alias or another case maps to the
   * real name). With `identify`, names are its keys, which are already what they read as.
   */
  const canonical = (name: string): string => {
    const after = renamed.get(lower(name)) ?? name;
    return edit.identify ? after : edit.resolve(after)?.name ?? after;
  };
  const requalified = new Set([...(edit.requalified ?? [])].map(lower));
  /** Whether a table, as the file spells it, moves to another schema in this edit. */
  const isRequalified = (name: string): boolean => requalified.size > 0 && (requalified.has(lower(name)) || requalified.has(lower(canonical(name))));
  const columnSpelling = (table: string, column: string): string => edit.resolve(table)?.columns(column) ?? column;
  const columnRenames = new Map<string, ReadonlyMap<string, string>>();
  for (const [table, columns] of edit.renamedColumns ?? []) if (columns.size > 0) columnRenames.set(lower(canonical(table)), columns);
  /** A column as it is named after the edit (`table` is a name as it reads after the edit). */
  const columnAfter = (table: string, column: string): string => columnRenames.get(lower(table))?.get(lower(column)) ?? column;
  /** A unit (ends named as after the edit) with its renamed columns spelled anew. */
  const withRenamedColumns = (unit: RefUnit): RefUnit => (columnRenames.size === 0 ? unit : {
    ...unit,
    fromColumns: unit.fromColumns.map((c) => columnAfter(unit.from, c)),
    toColumns: unit.toColumns.map((c) => columnAfter(unit.to, c)),
  });
  const columnsDiffer = (a: RefUnit, b: RefUnit): boolean =>
    a.fromColumns.some((c, i) => c !== b.fromColumns[i]) || a.toColumns.some((c, i) => c !== b.toColumns[i]);
  const endText = (table: string, columns: readonly string[]): string => {
    const reference = edit.resolve(table)?.reference ?? dbmlName(table);
    const spelled = columns.map((c) => dbmlName(columnSpelling(table, c)));
    return spelled.length === 1 ? `${reference}.${spelled[0]}` : `${reference}.(${spelled.join(', ')})`;
  };
  /** A unit's ends and operator (§2.3 operators, the foreign-key end marked possibly null, D18). */
  const refBody = (unit: RefUnit): string => {
    const from = endText(unit.from, unit.fromColumns);
    const to = endText(unit.to, unit.toColumns);
    return unit.cardinality === 'one-to-one' ? `${to} ?- ${from}`
      : unit.cardinality === 'many-to-many' ? `${from} <>? ${to}`
        : `${from} >? ${to}`;
  };
  /** The Ref line for a unit. */
  const refText = (unit: RefUnit, rest = ''): string => `${unit.role !== undefined ? `Ref ${dbmlName(unit.role)}` : 'Ref'}: ${refBody(unit)}${rest}`;
  const checkUnit = (unit: RefUnit, line?: number): void => {
    const sameColumns = lower(unit.from) === lower(unit.to)
      && unit.fromColumns.length === unit.toColumns.length
      && unit.fromColumns.every((c, i) => lower(c) === lower(unit.toColumns[i]));
    if (sameColumns) refuse(file, `The relationship ${unit.from}.(${unit.fromColumns.join(', ')}) joins a column set to itself, which DBML refuses.`, line);
    for (const end of [unit.from, unit.to]) {
      if (edit.resolve(end)?.storage === 'yaml') {
        refuse(file, `${end} is a YAML table, and a DBML relationships file can only name DBML tables. ${DBML_CONVERT_FIRST_MESSAGE}.`, line);
      }
    }
  };

  // --- Read the file ---------------------------------------------------------
  const hadBom = oldText !== null && oldText.charCodeAt(0) === 0xfeff;
  const text = oldText === null ? '' : stripBom(oldText);
  const eol = oldText === null ? '\n' : eolOf(text);
  let ast: AstNode | undefined;
  /** Each Ref in the file: its unit as read and, for a bare `-` whose orientation the keys cannot settle, the other way round. */
  const current: Array<{ ref: RefNode; line: number; unit: RefUnit; spelledNames: string[]; alt?: { unit: RefUnit; spelledNames: string[] } }> = [];
  /** The file's pending relationships (D27): each one's unit, as named after the edit, and its line's span. */
  const pendingLines: Array<{ unit: RefUnit; start: number; end: number; spelledNames: string[] }> = [];
  /**
   * The key of a table as the file writes it: what `identify` answers for its name, qualifier and
   * the file its own `use` line imports; without `identify`, the name as written.
   */
  let keyOf: (table: string, qualifier?: string, path?: string, columns?: readonly string[]) => string = (table) => table;
  /** The file's stored Refs with each end named by its key ({@link keyOf}). */
  const keyed = (stored: DbmlStoredRef): Relationship[] => {
    if (!edit.identify || stored.relationships.length === 0) return stored.relationships;
    // Each end keyed once, with all its columns (a spelling two use lines share is told apart by them).
    const owner = keyOf(stored.relationships[0].fromModel, stored.ownerQualifier, undefined, stored.relationships.map((r) => r.fromColumn));
    const target = keyOf(stored.relationships[0].toModel, stored.targetQualifier, undefined, stored.relationships.map((r) => r.toColumn));
    return stored.relationships.map((r) => ({ ...r, fromModel: owner, toModel: target }));
  };
  if (oldText !== null) {
    // One parse of the old text: its reading, and the tree the splice below works on (#397).
    const { reading, parsed } = readRelationshipsParsed(text, parser);
    if (edit.identify) {
      const identify = edit.identify;
      const folder = dirnamePosix(file);
      // Each spelling's table files, in line order, once per file (not per Ref end).
      const filesBySpelling = new Map<string, string[]>();
      for (const u of reading.useTables ?? []) {
        const key = `${u.qualifier === undefined ? '\u0001' : lower(u.qualifier)}\u0000${lower(u.table)}`;
        const resolved = normalisePosix(resolvePosix(folder, withExtension(u.path)));
        const list = filesBySpelling.get(key) ?? [];
        if (!list.includes(resolved)) list.push(resolved);
        filesBySpelling.set(key, list);
      }
      keyOf = (table, qualifier, path, columns) => {
        const files = path === undefined
          ? filesBySpelling.get(`${qualifier === undefined ? '\u0001' : lower(qualifier)}\u0000${lower(table)}`) ?? []
          : [];
        // The same spelling imported from two or more files ([3003] in every parser): no line is the end's own.
        const shared = files.length > 1 && new Set(files.map((f) => {
          const id = tableIdOfPath(f);
          return id !== undefined ? tableIdKey(id) : lower(f);
        })).size > 1;
        const usePath = path ?? (!shared && files.length > 0 ? files[0] : undefined);
        return identify({
          name: table,
          ...(qualifier !== undefined ? { qualifier } : {}),
          ...(usePath !== undefined ? { path: usePath } : {}),
          ...(shared ? { paths: files, columns: columns ?? [] } : {}),
        }) ?? table;
      };
    }
    for (const stored of reading.pending ?? []) {
      const rels = keyed(stored);
      if (rels.length === 0) continue;
      pendingLines.push({
        start: stored.start,
        end: stored.fullEnd,
        spelledNames: [rels[0].fromModel, rels[0].toModel],
        unit: {
          from: canonical(rels[0].fromModel),
          to: canonical(rels[0].toModel),
          fromColumns: rels.map((r) => r.fromColumn),
          toColumns: rels.map((r) => r.toColumn),
          cardinality: rels[0].cardinality,
          ...(rels[0].role !== undefined ? { role: rels[0].role } : {}),
        },
      });
    }
    if (!reading.readable) {
      const problem = reading.problems[0];
      const message = (problem?.message ?? 'it does not read').replace(/\. No relationship is read from (it|the file) until[^]*$/, '').replace(/\.$/, '');
      const where = problem?.line !== undefined && !/^line \d/i.test(message) ? `line ${problem.line}: ` : '';
      refuse(file, `Fix the DBML in ${file} first (${where}${message}). ERD Studio never rewrites a file it cannot read.`, problem?.line);
    }
    // The tree the reading was made from (a lex and parse, no binding: binding a large file's `use`
    // lines is most of a compile, and a compile would be kept in the compile cache).
    ast = (parsed ?? parseSyntax(text, parser)).ast;
    const refNodes = new Map<number, AstNode>();
    for (const node of topLevel(ast)) if (lower(elementType(node) ?? '') === 'ref') refNodes.set(node.start, node);
    for (const stored of reading.refs) {
      const node = refNodes.get(stored.start);
      if (!node) continue;
      let rels = keyed(stored);
      const reversed = rels.map((r) => ({ ...r, fromModel: r.toModel, fromColumn: r.toColumn, toModel: r.fromModel, toColumn: r.fromColumn }));
      let undecided = false;
      if (stored.oneToOneDirection === 'keys') {
        // A bare `-`: oriented by keys exactly as attachRelationships reads it (the shared rule). When a
        // table's key is not given, both orientations are tried against the desired units below.
        const fromKey = edit.resolve(canonical(rels[0].fromModel))?.primaryKey;
        const toKey = edit.resolve(canonical(rels[0].toModel))?.primaryKey;
        if (fromKey === undefined || toKey === undefined) undecided = true;
        else if (reverseBareOneToOne(fromKey, rels.map((r) => r.fromColumn), toKey, rels.map((r) => r.toColumn))) rels = reversed;
      }
      const unitOf = (list: typeof rels): RefUnit => ({
        from: canonical(list[0].fromModel),
        to: canonical(list[0].toModel),
        fromColumns: list.map((r) => r.fromColumn),
        toColumns: list.map((r) => r.toColumn),
        cardinality: list[0].cardinality,
        ...(list[0].role !== undefined ? { role: list[0].role } : {}),
      });
      current.push({
        ref: refNodeOf(node),
        line: stored.line,
        unit: unitOf(rels),
        spelledNames: [rels[0].fromModel, rels[0].toModel],
        ...(undecided ? { alt: { unit: unitOf(reversed), spelledNames: [reversed[0].fromModel, reversed[0].toModel] } } : {}),
      });
    }
  }

  if (oldText === null && edit.identify) {
    const identify = edit.identify;
    keyOf = (table, qualifier, path) => identify({ name: table, ...(qualifier !== undefined ? { qualifier } : {}), ...(path !== undefined ? { path } : {}) }) ?? table;
  }

  // --- Desired units -----------------------------------------------------------
  // Owners as named after the edit, however the caller keyed them.
  const listed = new Set([...edit.owners.keys()].map((k) => lower(canonical(k))));
  const desired: RefUnit[] = [];
  for (const [, entry] of edit.owners) {
    if (entry) desired.push(...relationshipUnits(entry.name, entry.relationships).map((u) => ({ ...u, from: canonical(u.from), to: canonical(u.to) })));
  }

  // --- Match current Refs to desired units ---------------------------------------
  const edits: TextEdit[] = [];
  const matched = new Set<RefUnit>();
  type Kept = {
    unit: RefUnit;
    ref: RefNode;
    mode: 'keep' | 'respell' | 'regenerate';
    desired?: RefUnit;
    /** The table names as the file spells them (from, to). */
    spelledNames: string[];
    /** An end of it (a table, or a column) was renamed in this edit. */
    renamed: boolean;
    /** Its sort key as the file has it, before any rename. */
    keyBefore: string;
    /** Its role as the file has it (a regenerated block-form Ref splices its name only when this differs). */
    readRole?: string;
    /** A column change with the same cardinality and role: only its ends are spliced (the operator keeps its bytes). */
    ends?: Array<{ side: AstNode; table: string; columns: string[] }>;
  };
  const kept: Kept[] = [];
  const cut: Array<{ unit: RefUnit; ref: RefNode; spelledNames: string[] }> = [];
  type KeptInput = Omit<Kept, 'keyBefore'>;
  const touched = new Set<string>();
  const renamedEnd = (names: readonly string[]): boolean => names.some((n) => renamed.has(lower(n)) || isRequalified(n));
  // The desired units by their ends key and by their identity key, each list in `desired`'s order, so finding
  // the first unmatched unit with a key is a lookup, not a scan of every desired unit with both keys worked
  // out again for each of the file's Refs (#397: a Delete Table lists every owner of a Ref to the table, and
  // a 30,000-Ref file made that seconds). The same unit as `desired.find` in order; `desired` gains units
  // only after this loop (pending lines turning live), which do not use these.
  const byEnds = new Map<string, RefUnit[]>();
  const byIdentity = new Map<string, RefUnit[]>();
  for (const d of desired) {
    const ends = endsKey(d);
    const identity = identityKey(d);
    (byEnds.get(ends) ?? byEnds.set(ends, []).get(ends)!).push(d);
    (byIdentity.get(identity) ?? byIdentity.set(identity, []).get(identity)!).push(d);
  }
  const firstUnmatched = (list: readonly RefUnit[] | undefined): RefUnit | undefined => list?.find((d) => !matched.has(d));
  const unmatchedEnds = (unit: RefUnit): RefUnit | undefined => (byEnds.size === 0 ? undefined : firstUnmatched(byEnds.get(endsKey(unit))));
  const unmatchedIdentity = (unit: RefUnit): RefUnit | undefined => (byIdentity.size === 0 ? undefined : firstUnmatched(byIdentity.get(identityKey(unit))));

  for (const entry of current) {
    // A bare `-` whose orientation is not settled reads the way a desired unit has it, if one does.
    // Every unit is matched with its renamed columns spelled as they are after the edit.
    let read = entry.unit;
    let { spelledNames } = entry;
    let unit = withRenamedColumns(read);
    if (entry.alt) {
      const altUnit = withRenamedColumns(entry.alt.unit);
      if (!unmatchedEnds(unit) && unmatchedEnds(altUnit)) {
        read = entry.alt.unit;
        unit = altUnit;
        spelledNames = entry.alt.spelledNames;
      }
    }
    const c = { ref: entry.ref, unit, spelledNames };
    const respell = renamedEnd(c.spelledNames) || columnsDiffer(read, unit);
    const keyBefore = refUnitSortKey({ ...read, from: spelledNames[0], to: spelledNames[1] });
    const keep = (k: KeptInput): void => { kept.push({ ...k, keyBefore }); };
    const touch = (...names: string[]): void => { for (const n of [...c.spelledNames, ...names]) touched.add(lower(n)); };
    const identical = unmatchedIdentity(c.unit);
    if (identical) {
      // The same link, cardinality and role: its bytes stay (re-spelled only where an end was renamed).
      matched.add(identical);
      keep({ unit: c.unit, ref: c.ref, mode: respell ? 'respell' : 'keep', desired: identical, spelledNames: c.spelledNames, renamed: respell });
      if (respell) touch(c.unit.from, c.unit.to);
      continue;
    }
    const same = unmatchedEnds(c.unit);
    if (same) {
      // Same ends and pairs, another cardinality or role: rewritten in place, in the file's own pair order.
      matched.add(same);
      const unit2: RefUnit = { ...same, fromColumns: [...c.unit.fromColumns], toColumns: [...c.unit.toColumns] };
      keep({ unit: unit2, ref: c.ref, mode: 'regenerate', desired: same, spelledNames: c.spelledNames, renamed: respell, ...(c.unit.role !== undefined ? { readRole: c.unit.role } : {}) });
      touch(same.from, same.to);
      continue;
    }
    const hint = edit.columnChanges?.get(entry.line);
    const becomes = hint ? unmatchedIdentity({ ...hint, from: canonical(hint.from), to: canonical(hint.to) }) : undefined;
    if (becomes) {
      // A column change the planner matched to this Ref: rewritten where it is, its settings and comment kept.
      matched.add(becomes);
      const sameOperator = becomes.cardinality === c.unit.cardinality && (becomes.role ?? '') === (c.unit.role ?? '');
      const ends = sameOperator ? endsOf(c.ref, c.unit, becomes) : undefined;
      keep({ unit: becomes, ref: c.ref, mode: 'regenerate', desired: becomes, spelledNames: c.spelledNames, renamed: respell, ...(c.unit.role !== undefined ? { readRole: c.unit.role } : {}), ...(ends ? { ends } : {}) });
      touch(becomes.from, becomes.to);
      continue;
    }
    if (!listed.has(lower(c.unit.from))) {
      keep({ unit: c.unit, ref: c.ref, mode: respell ? 'respell' : 'keep', spelledNames: c.spelledNames, renamed: respell });
      if (respell) touch(c.unit.from, c.unit.to);
      continue;
    }
    cut.push({ unit: c.unit, ref: c.ref, spelledNames: c.spelledNames });
    touch(c.unit.from, c.unit.to);
  }
  // --- Pending relationships (D27) ---------------------------------------------------------
  // A pending line stays while its unit is desired and still cannot be live; it becomes a live Ref
  // (its line cut) once both ends have .dbml files with those columns; it goes when its owner is
  // listed without it, or was deleted. A new unit that cannot be live is written pending only when
  // the caller asks (Convert); otherwise it is refused below, as before.
  const liveable = (unit: RefUnit): boolean => [[unit.from, unit.fromColumns], [unit.to, unit.toColumns]].every(([name, columns]) => {
    const table = edit.resolve(name as string);
    return table !== undefined && table.storage === 'dbml' && (columns as string[]).every((c) => table.columns(c) !== undefined);
  });
  const pendingCuts: TextEdit[] = [];
  /** Pending lines re-spelled in place (an end or column renamed, or a slot a renamed unit takes). */
  const pendingEdits: TextEdit[] = [];
  const stillPending = new Set<RefUnit>();
  const newPending: RefUnit[] = [];
  /** Lines whose listed owner no longer holds them here: cut, unless a new unit of that owner takes the slot (below). */
  const ownerCuts: Array<{ unit: RefUnit; start: number; end: number }> = [];
  /** A pending line's Ref text, and where it starts, or null when the line is not one (never, for a line read as pending). */
  const pendingRefOf = (line: { start: number; end: number }): { at: number; ref: string } | null => {
    const raw = text.slice(line.start, line.end).replace(/\r?\n$/, '');
    const m = /^([ \t]*\/\/[ \t]*erd-studio pending:[ \t]*)(\S.*?)[ \t]*$/i.exec(raw);
    return m ? { at: line.start + m[1].length, ref: m[2] } : null;
  };
  /** A pending line naming a table or column this edit renames: only those names are spelled anew. */
  const respellPending = (line: { start: number; end: number }): void => {
    const found = pendingRefOf(line);
    if (!found) return;
    const out = respellRefLine(found.ref);
    if (out !== found.ref) pendingEdits.push({ start: found.at, end: found.at + found.ref.length, text: out });
  };
  for (const pendingLine of pendingLines) {
    const unit = withRenamedColumns(pendingLine.unit);
    const owner = lower(unit.from);
    const respell = renamedEnd(pendingLine.spelledNames) || columnsDiffer(pendingLine.unit, unit);
    const wanted = desired.find((d) => !matched.has(d) && identityKey(d) === identityKey(unit));
    if (wanted) {
      matched.add(wanted);
      if (liveable(wanted)) {
        pendingCuts.push({ start: pendingLine.start, end: pendingLine.end, text: '' });
        stillPending.add(wanted); // re-added below as a live insert
      } else if (respell) {
        respellPending(pendingLine);
      }
      continue;
    }
    if (listed.has(owner)) {
      // Its owner no longer holds it here: dropped from the list, deleted, or moved to another folder
      // (whose file gains it, still pending while it cannot be live).
      ownerCuts.push({ unit, start: pendingLine.start, end: pendingLine.end });
      continue;
    }
    // An owner this edit does not list: its pending line turns live once both ends have files with those columns.
    if (liveable(unit)) {
      pendingCuts.push({ start: pendingLine.start, end: pendingLine.end, text: '' });
      desired.push(unit);
      continue;
    }
    if (respell) respellPending(pendingLine);
  }
  const inserted = desired.filter((d) => !matched.has(d) || stillPending.has(d));
  const pendingBeforeKeys = new Set((edit.pendingBefore ?? []).map((u) => identityKey(withRenamedColumns({ ...u, from: canonical(u.from), to: canonical(u.to) }))));
  /** A cut line of the same owner, columns, cardinality and role that a new unit replaces (a renamed end the edit does not name). */
  const slotOf = (unit: RefUnit): { unit: RefUnit; start: number; end: number } | undefined => ownerCuts.find((c) => lower(c.unit.from) === lower(unit.from)
    && c.unit.fromColumns.map(lower).join(',') === unit.fromColumns.map(lower).join(',')
    && c.unit.toColumns.length === unit.toColumns.length
    && c.unit.cardinality === unit.cardinality && (c.unit.role ?? '') === (unit.role ?? '')
    && !liveable(c.unit));
  for (let i = inserted.length - 1; i >= 0; i--) {
    const unit = inserted[i];
    if (liveable(unit)) continue;
    if (edit.writePending || pendingBeforeKeys.has(identityKey(unit))) {
      newPending.push(unit);
      inserted.splice(i, 1);
      continue;
    }
    // A pending relationship whose other end was renamed outside this edit (a YAML table): the line is re-spelled in place.
    const slot = slotOf(unit);
    if (slot) {
      ownerCuts.splice(ownerCuts.indexOf(slot), 1);
      const found = pendingRefOf(slot);
      if (found) pendingEdits.push({ start: found.at, end: found.at + found.ref.length, text: refText(unit) });
      inserted.splice(i, 1);
    }
  }
  for (const c of ownerCuts) pendingCuts.push({ start: c.start, end: c.end, text: '' });
  newPending.sort((a, b) => (refUnitSortKey(a) < refUnitSortKey(b) ? -1 : refUnitSortKey(a) > refUnitSortKey(b) ? 1 : 0));
  for (const unit of inserted) for (const n of [unit.from, unit.to]) touched.add(lower(n));

  // --- Refusals ---------------------------------------------------------------------
  for (const k of kept) if (k.mode === 'regenerate') checkUnit(k.unit, undefined);
  for (const unit of inserted) {
    checkUnit(unit);
    // A new Ref to a table with no file would not compile, and a relationships file that does not
    // compile is read as holding nothing (Law 5). A Ref already in the file stays as it is.
    const missing = [unit.from, unit.to].find((end) => edit.resolve(end) === undefined);
    if (missing !== undefined) {
      refuse(file, `The relationship ${unit.from}.(${unit.fromColumns.join(', ')}) → ${unit.to}.(${unit.toColumns.join(', ')}) names ${missing}, which has no table file, so it cannot be written to ${file}.`);
    }
  }
  {
    const seen = new Map<string, RefUnit>();
    for (const unit of [...kept.map((k) => k.unit), ...inserted]) {
      const key = endpointsKey(unit);
      const held = seen.get(key);
      if (held) {
        refuse(file, `Two relationships in ${file} join the same columns (${held.from}.(${held.fromColumns.join(', ')}) and ${held.to}.(${held.toColumns.join(', ')})), which DBML refuses; keep one.`);
      }
      seen.set(key, unit);
    }
  }

  // --- Ref edits ----------------------------------------------------------------------
  const restOf = (ref: RefNode): string => {
    // Settings and the trailing comment stay: everything after the ends, up to the end of the node.
    if (ref.application && ref.node.body === ref.application && ref.right) return text.slice(ref.right.end, ref.node.end);
    const settings = ref.application?.args?.find?.((a: AstNode) => a?.kind === '<list-expression>');
    return settings ? ` ${text.slice(settings.start, settings.end)}` : '';
  };
  const respelled = (k: Kept): string =>
    // Each end whose table was renamed is spelled anew, and each renamed column token; the operator and the rest keep their bytes.
    applyTextEdits(text.slice(k.ref.node.start, k.ref.node.end), endRespellings([k.ref.left, k.ref.right], k.ref.node.start));
  /**
   * A regenerated Ref. A one-line Ref is written anew with its settings kept; a block-form Ref
   * (`Ref name {\n  // …\n  a.x > b.y [settings]\n}`) keeps its block and comments, and only its
   * ends, operator and name are spliced.
   */
  const regenerated = (k: Kept): string => {
    const node = k.ref.node;
    if (k.ends) {
      const base = node.start as number;
      return applyTextEdits(text.slice(node.start, node.end), k.ends.map((e) => ({ start: e.side.start - base, end: e.side.end - base, text: endText(e.table, e.columns) })));
    }
    const callee = k.ref.application?.callee;
    if (!(k.ref.application && node.body !== k.ref.application && callee)) return refText(k.unit, restOf(k.ref));
    const base = node.start as number;
    const spans: TextEdit[] = [{ start: callee.start - base, end: callee.end - base, text: refBody(k.unit) }];
    if ((k.unit.role ?? '') !== (k.readRole ?? '')) {
      const name = node.name as AstNode | undefined;
      const type = node.type as AstNode;
      if (k.unit.role === undefined) {
        if (name) spans.push({ start: type.end - base, end: name.end - base, text: '' });
      } else if (name) {
        spans.push({ start: name.start - base, end: name.end - base, text: dbmlName(k.unit.role) });
      } else {
        spans.push({ start: type.end - base, end: type.end - base, text: ` ${dbmlName(k.unit.role)}` });
      }
    }
    return applyTextEdits(text.slice(node.start, node.end), spans);
  };
  const lineText = (k: Kept): string => (k.mode === 'regenerate' ? regenerated(k) : respelled(k));
  /** A moving Ref's text with its own trailing comment, which the cut takes from its old place. */
  const movedText = (k: Kept): string => {
    const end = k.ref.node.end as number;
    const tail = text.slice(end, lineEndOf(text, end));
    return `${lineText(k)}${/^[ \t]*(\/\/|\/\*)/.test(tail) ? tail : ''}`;
  };

  // A Ref re-spelled (or regenerated) with a renamed end moves only when its new sort key puts it out
  // of order with its neighbours where its old key did not (§4.5 step 2); every other kept Ref stays.
  const moving: Array<{ unit: RefUnit; text: string }> = [];
  const staying: Kept[] = [];
  const inFileOrder = kept.slice().sort((a, b) => a.ref.node.start - b.ref.node.start);
  const keyBefore = (k: Kept): string => k.keyBefore;
  const sign = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  for (const [i, k] of inFileOrder.entries()) {
    if (k.renamed && k.mode !== 'keep') {
      const neighbours = [inFileOrder[i - 1], inFileOrder[i + 1]].filter((n): n is Kept => n !== undefined);
      const outOfOrder = neighbours.some((n) => sign(keyBefore(k), keyBefore(n)) !== sign(refUnitSortKey(k.unit), refUnitSortKey(n.unit)));
      if (outOfOrder) {
        moving.push({ unit: k.unit, text: movedText(k) });
        edits.push(cutEdit(text, k.ref.node));
        continue;
      }
    }
    staying.push(k);
    if (k.mode === 'keep') continue;
    // A regenerated head is rewritten with its settings and trailing comment kept; a re-spelled one changes only its ends.
    const out = lineText(k);
    if (out !== text.slice(k.ref.node.start, k.ref.node.end)) edits.push({ start: k.ref.node.start, end: k.ref.node.end, text: out });
  }
  for (const c of cut) edits.push(cutEdit(text, c.ref.node));

  // New Refs (and moved ones) at their sorted places among the Refs that stay.
  const additions: Array<{ unit: RefUnit; text: string; moved?: boolean }> = [
    ...inserted.map((unit) => ({ unit, text: refText(unit) })),
    ...moving.map((m) => ({ ...m, moved: true })),
  ].sort((a, b) => (refUnitSortKey(a.unit) < refUnitSortKey(b.unit) ? -1 : refUnitSortKey(a.unit) > refUnitSortKey(b.unit) ? 1 : 0));
  // --- use lines (§4.5 step 5): only for the tables this edit touched -------------------
  const pathChanged = new Set([...(edit.pathChanged ?? []), ...requalified].map(lower));
  // A renamed table may be named by its old name: its new name is what resolves after the edit
  // (and finds the old line through oldNamesOf), so it is handled under that name first.
  for (const [from, to] of renamed) if (pathChanged.has(from)) pathChanged.add(lower(to));
  for (const name of pathChanged) touched.add(name);
  const remaining = new Set<string>();
  for (const k of staying) for (const n of [k.unit.from, k.unit.to]) remaining.add(lower(n));
  for (const a of additions) for (const n of [a.unit.from, a.unit.to]) remaining.add(lower(n));
  const uses = ast ? useLinesOf(ast, text, file) : [];
  const useEdits: TextEdit[] = [];
  const handled = new Set<AstNode>();
  const oldNamesOf = (name: string): string[] => [...renamed.entries()].filter(([, to]) => lower(to) === lower(name)).map(([from]) => from);
  const linesFor = (name: string): UseLine[] => {
    const names = new Set([lower(name), ...oldNamesOf(name).map(lower)]);
    const target = edit.resolve(name)?.path;
    // With `identify`, a specifier names the table its key says (its own line's file tells twins apart).
    const specifies = (u: UseLine): boolean => (edit.identify
      ? u.tables.some((t) => names.has(lower(keyOf(t.table, t.qualifier, u.resolved))))
        || (u.wildcard && names.has(lower(keyOf(u.stem, undefined, u.resolved))))
      : u.tables.some((t) => names.has(t.name)) || (u.wildcard && names.has(lower(u.stem))));
    return uses.filter((u) => !handled.has(u.node) && !isRelationshipsPath(u.resolved) && (
      specifies(u)
      || (target !== undefined && u.resolved === normalisePosix(target))
    ));
  };
  /** A line that imports only this table (so deleting or rewriting it takes nothing else away). */
  const only = (u: UseLine): boolean => u.wildcard || u.specifierCount <= 1;
  const newUses: Array<{ path: string; line: string }> = [];
  // Tables a Ref in the file named before the edit (as read, and as named after it).
  const namedBefore = new Set<string>();
  for (const c of current) for (const n of [c.unit.from, c.unit.to, ...c.spelledNames]) namedBefore.add(lower(n));
  // A table no Ref here names, before or after the edit, whose path changed but which still has a
  // file: its line (a hand-added or orphaned one) is rewritten, never left pointing at the old path
  // (§1.3). A table whose last Ref this edit cuts loses its line, wherever it moved.
  const stillFiled = (name: string): boolean =>
    !remaining.has(name) && !namedBefore.has(name) && pathChanged.has(name) && edit.resolve(name) !== undefined;
  const rank = (name: string): number => (remaining.has(name) ? 2 : stillFiled(name) ? 1 : 0);
  // Tables a Ref still names first, so a renamed table's old line is rewritten, not cut and re-added.
  const order = [...touched].sort((a, b) => rank(b) - rank(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const name of order) {
    const lines = linesFor(name);
    if (remaining.has(name) || stillFiled(name)) {
      const table = edit.resolve(name);
      if (!table) continue; // a dangling end: no file to point at
      const path = usePathBetween(file, table.path);
      const line = `use { table ${table.reference} } from '${path}'`;
      const target = normalisePosix(table.path);
      const good = lines.find((u) => u.resolved === target && (u.wildcard || u.tables.some((t) => t.text === table.reference)));
      if (good) {
        handled.add(good.node);
        for (const u of lines) if (u !== good && u.resolved === target && only(u)) { handled.add(u.node); useEdits.push(cutEdit(text, u.node)); }
        continue;
      }
      const rewritable = lines.filter(only);
      if (rewritable.length > 0) {
        handled.add(rewritable[0].node);
        useEdits.push({ start: rewritable[0].node.start, end: rewritable[0].node.end, text: line });
        for (const u of rewritable.slice(1)) { handled.add(u.node); useEdits.push(cutEdit(text, u.node)); }
        continue;
      }
      if (remaining.has(name)) newUses.push({ path, line });
    } else {
      for (const u of lines) {
        if (!only(u) || !inLibrary(u.resolved)) continue;
        handled.add(u.node);
        useEdits.push(cutEdit(text, u.node));
      }
    }
  }
  newUses.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const keptUses = uses.filter((u) => !useEdits.some((e) => e.text === '' && e.start <= u.node.start && e.end >= u.node.end));
  // The comment lines the file starts with (ERD Studio's own header, or one written by hand) describe
  // the file, not the use line under them: a new use line never goes above them (#275).
  const headerFloor = leadingCommentEnd(text);
  for (const added of newUses) {
    const before = keptUses.find((u) => u.importPath > added.path);
    if (before) {
      const at = Math.max(attachedStart(text, before.node, headerFloor), Math.min(headerFloor, before.node.start));
      useEdits.push({ start: at, end: at, text: `${added.line}${eol}` });
      continue;
    }
    const last = keptUses[keptUses.length - 1] ?? uses[uses.length - 1];
    if (last) {
      const at = Math.max(last.node.fullEnd, last.node.end);
      useEdits.push({ start: at, end: at, text: `${text[at - 1] === '\n' ? '' : eol}${added.line}${eol}` });
      continue;
    }
    const at = headerEnd(text);
    const firstElement = topLevel(ast).find((n) => n.start >= at);
    const blankAfter = firstElement !== undefined && at === 0;
    useEdits.push({ start: at, end: at, text: `${at > 0 && text[at - 1] !== '\n' ? eol : ''}${added.line}${eol}${blankAfter && added === newUses[newUses.length - 1] ? eol : ''}` });
  }

  const stayingInOrder = staying.slice().sort((a, b) => a.ref.node.start - b.ref.node.start);
  const allRefNodes = current.map((c) => c.ref.node).sort((a, b) => a.start - b.start);
  const refInserts: TextEdit[] = [];
  for (const addition of additions) {
    const key = refUnitSortKey(addition.unit);
    const beforeIndex = stayingInOrder.findIndex((k) => refUnitSortKey(currentKeyOf(k)) > key);
    const before = beforeIndex === -1 ? undefined : stayingInOrder[beforeIndex];
    const previous = beforeIndex > 0 ? stayingInOrder[beforeIndex - 1] : undefined;
    const owner = lower(addition.unit.from);
    if (before && previous && lower(currentKeyOf(before).from) !== owner && lower(currentKeyOf(previous).from) === owner) {
      // The Ref after it starts the next foreign-key table's group, below the
      // blank line between the groups (W3): join this table's group, after its
      // last Ref, rather than landing in a block of its own.
      const node = previous.ref.node;
      let at = Math.max(node.fullEnd, node.end);
      if (text[at - 1] !== '\n') {
        const lineEnd = text.indexOf('\n', at);
        at = lineEnd === -1 ? text.length : lineEnd + 1;
      }
      refInserts.push({ start: at, end: at, text: `${text[at - 1] === '\n' ? '' : eol}${addition.text}${eol}` });
      continue;
    }
    if (before) {
      const at = attachedStart(text, before.ref.node);
      refInserts.push({ start: at, end: at, text: `${addition.text}${eol}` });
      continue;
    }
    const last = stayingInOrder[stayingInOrder.length - 1]?.ref.node ?? allRefNodes[allRefNodes.length - 1];
    if (last) {
      const at = Math.max(last.fullEnd, last.end);
      refInserts.push({ start: at, end: at, text: `${text[at - 1] === '\n' ? '' : eol}${addition.text}${eol}` });
      continue;
    }
    const at = text.length;
    const lead = text === '' ? (newUses.length > 0 ? eol : '') : text.endsWith(`${eol}${eol}`) || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? eol : `${eol}${eol}`;
    refInserts.push({ start: at, end: at, text: `${refInserts.some((e) => e.start === at) ? '' : lead}${addition.text}${eol}` });
  }

  const pendingBlock = newPending.map((unit) => pendingRefLine(refText(unit)));
  if (oldText === null) {
    const header = DBML_RELATIONSHIPS_FILE_HEADER;
    const useBlock = newUses.map((u) => u.line).join('\n');
    const refBlock = additions.map((a) => a.text).join('\n');
    const tail = pendingBlock.length > 0 ? `\n${pendingBlock.join('\n')}\n` : '';
    if (additions.length === 0) return `${header}\n${tail}`;
    return separateRefGroups(`${header}\n${useBlock}${useBlock ? '\n' : ''}\n${refBlock}\n${tail}`, '\n', parser);
  }
  if (pendingBlock.length > 0) {
    // New pending lines go at the end of the file, after a blank line.
    const at = text.length;
    const lead = text === '' ? '' : text.endsWith('\n\n') ? '' : text.endsWith('\n') ? eol : `${eol}${eol}`;
    refInserts.push({ start: at, end: at, text: `${refInserts.some((e) => e.start === at) ? eol : lead}${pendingBlock.join(eol)}${eol}` });
  }
  const fileEdits = [...closeCutGaps(text, [...useEdits, ...edits], [...pendingEdits, ...refInserts]), ...pendingEdits, ...pendingLineCuts(text, pendingCuts)];
  const { text: spliced, spans } = applyTextEditsTracked(text, [...fileEdits, ...refInserts]);
  // The blank line between foreign-key tables (W3) goes only next to a Ref this edit added: the
  // Refs the file had keep their spacing (a rename or a move re-spells them, never regroups them),
  // and a no-op stays byte-identical.
  // A Ref a rename moved (to keep the file sorted) is the file's own Ref in a new place: it gets the
  // blank line only in a file that already sets its foreign-key tables apart (as ERD Studio writes
  // them), never in one whose Refs the user kept together.
  const movedGetBlank = moving.length > 0 && separateRefGroups(text, eol, parser) === text;
  const added = spans.slice(fileEdits.length).filter((_, i) => !(additions[i]?.moved && !movedGetBlank));
  const out = added.length === 0 ? spliced : separateRefGroups(spliced, eol, parser, added);
  return hadBom ? `﻿${out}` : out;

  /**
   * Which side of a Ref (as written) is which end of `read`, paired with the
   * table and columns `becomes` puts there; undefined when that is not plain
   * (an end that does not read, or a self-reference whose two sides match
   * the same end).
   */
  function endsOf(ref: RefNode, read: RefUnit, becomes: RefUnit): Array<{ side: AstNode; table: string; columns: string[] }> | undefined {
    const sides = [ref.left, ref.right];
    const roles = sides.map((side) => {
      const parts = endParts(side);
      if (!parts) return undefined;
      const named = keyOf(parts.table, parts.qualifier, undefined, parts.columns);
      const table = lower(canonical(named));
      const columns = parts.columns.map((c) => lower(columnAfter(canonical(named), c))).join(',');
      const isFrom = table === lower(read.from) && columns === read.fromColumns.map(lower).join(',');
      const isTo = table === lower(read.to) && columns === read.toColumns.map(lower).join(',');
      return isFrom === isTo ? undefined : isFrom ? 'from' : 'to';
    });
    if (roles[0] === undefined || roles[1] === undefined || roles[0] === roles[1]) return undefined;
    return sides.map((side, i) => (roles[i] === 'from'
      ? { side: side!, table: becomes.from, columns: becomes.fromColumns }
      : { side: side!, table: becomes.to, columns: becomes.toColumns }));
  }

  /** A Ref line (a pending line's) with each renamed end spelled anew; everything else kept verbatim. */
  function respellRefLine(refLine: string): string {
    if (renamed.size === 0 && columnRenames.size === 0 && requalified.size === 0) return refLine;
    let compiled;
    try {
      compiled = parseSyntax(refLine, parser);
    } catch {
      return refLine;
    }
    const node = topLevel(compiled.ast).find((n) => lower(elementType(n) ?? '') === 'ref');
    if (!node) return refLine;
    const ref = refNodeOf(node);
    return applyTextEdits(refLine, endRespellings([ref.left, ref.right], 0));
  }

  /**
   * The spans that re-spell Ref ends (offsets less `base`): an end whose table
   * was renamed or moved to another schema is written anew; otherwise only
   * its renamed column tokens are, so a qualifier, alias or quoting the file
   * uses for the table stays.
   */
  function endRespellings(sides: Array<AstNode | undefined>, base: number): TextEdit[] {
    const spans: TextEdit[] = [];
    for (const side of sides) {
      const parts = endParts(side);
      if (!parts || !side) continue;
      const named = keyOf(parts.table, parts.qualifier, undefined, parts.columns);
      const table = canonical(named);
      const after = parts.columns.map((c) => columnAfter(table, c));
      if (renamed.has(lower(named)) || isRequalified(named)) {
        spans.push({ start: side.start - base, end: side.end - base, text: endText(table, after) });
        continue;
      }
      const tokens = columnTokens(side);
      if (tokens.length !== parts.columns.length) continue;
      parts.columns.forEach((c, i) => {
        if (after[i] === c) return;
        spans.push({ start: tokens[i].start - base, end: tokens[i].end - base, text: dbmlName(columnSpelling(table, after[i])) });
      });
    }
    return spans;
  }

  /** The sort key of a Ref that stays, as it reads after the edit. */
  function currentKeyOf(k: Kept): RefUnit {
    return k.unit;
  }
}
