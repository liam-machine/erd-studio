/**
 * Which tables a relationships file's text can name, without parsing it: so
 * opening a diagram parses only the relationships files that may hold a Ref
 * of its tables (§5.1, §7.6). On a large library one relationships file can
 * hold tens of thousands of Refs and take seconds to parse; a diagram whose
 * tables it never names needs none of them.
 *
 * The answer may say "maybe" for a file that names none of them (a name in a
 * comment, a column of the same name, a name that is part of a longer one);
 * it says "no" only when no Ref end in the file can be spelled as one of the
 * names:
 *
 * - the reader takes each Ref end's table part from the parser, which
 *   unquotes a quoted name; without a backslash in the file (an escape could
 *   spell a name the text does not hold) that name is in the text as it is;
 * - names are compared without case everywhere (`toLowerCase`), so the text
 *   and the names are folded alike: lower case, with the final sigma folded
 *   to σ (the one context-dependent mapping of `toLowerCase`, so folding is
 *   then a mapping of each character and a name in the text is a name in
 *   the folded text);
 * - in a text that is all ASCII, a name made only of `[a-z0-9_]` is looked up
 *   among the text's maximal runs of those characters: a DBML name is never
 *   next to one of them (an unquoted name is a whole token of the lexer,
 *   whose identifiers include all of them; a quoted one sits between
 *   quotes). Any other name, or any name in a text that is not ASCII, is
 *   looked for as a substring of the folded text.
 *
 * Pure: no file access, no `vscode`.
 */

import { findConflictMarkers } from '@erd-studio/core';

/** What {@link relationshipsTextNames} found in one text. */
export interface RelationshipsTextNames {
  /** The text may name anything (it holds a backslash). */
  readonly any: boolean;
  /** Its folded `[a-z0-9_]` runs, when the text is all ASCII. */
  readonly words?: ReadonlySet<string>;
  /** The folded text. */
  readonly folded: string;
  /** The text holds git conflict markers: the reader refuses it before parsing. */
  readonly conflict: boolean;
}

/** `text` as names are compared: lower case, the final sigma as σ. */
export function foldName(text: string): string {
  return text.toLowerCase().replace(/ς/g, 'σ');
}

const ASCII_ONLY = /^[\x00-\x7f]*$/;
const WORD = /^[a-z0-9_]+$/;

/** Scan one relationships file's text (see the module comment). */
export function relationshipsTextNames(text: string): RelationshipsTextNames {
  const folded = foldName(text);
  const conflict = findConflictMarkers(text) !== null;
  if (text.includes('\\')) return { any: true, folded, conflict };
  if (!ASCII_ONLY.test(text)) return { any: false, folded, conflict };
  return { any: false, words: new Set(folded.match(/[a-z0-9_]+/g) ?? []), folded, conflict };
}

/**
 * Whether a text {@link relationshipsTextNames} scanned can name one of
 * `names` (any case): false only when no Ref end in it can be spelled as one.
 */
export function textMayName(scan: RelationshipsTextNames, names: Iterable<string>): boolean {
  if (scan.any) return true;
  for (const name of names) {
    const wanted = foldName(name);
    if (wanted === '') continue;
    if (scan.words !== undefined && WORD.test(wanted) ? scan.words.has(wanted) : scan.folded.includes(wanted)) return true;
  }
  return false;
}
