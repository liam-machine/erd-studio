/**
 * ERD Studio's DBML writers as the host uses them: core's splicers
 * (`@erd-studio/core/dbml`), with the formatter applied where it keeps a
 * file's layout rather than replacing it. The canonical layout (`formatDbml`:
 * aligned columns, long settings lists one per line, two-space indents, one
 * blank line at most) is what ERD Studio writes a new file in. An edit of an
 * existing file changes only the lines the splice wrote (#275; the reference
 * doc's promise that formatting survives an edit); in a file already in the
 * canonical layout, those lines are written in it.
 *
 * Every host module that writes DBML imports the writers from here, never
 * from core (`test/unit/dbmlWriters.test.ts` holds that), so no write path
 * can skip the rule. Three rules:
 *
 * - **A no-op stays a no-op.** An edit whose splice leaves the text as it was
 *   returns it unchanged, unformatted: a file is never rewritten just because
 *   an edit looked at it. Callers keep detecting no-op writes by comparing the
 *   result with the text they passed in.
 * - **An edit changes only the lines it touches** (#275). No line the
 *   splice did not write is re-aligned, in any file. In a file already in
 *   the canonical layout the touched lines are formatted, so a new or renamed
 *   line lines up with its group where it fits the group's widths; a name
 *   that becomes its group's longest goes in with single spaces and does not
 *   re-pad the rest. A file laid out any other way gets the splice alone.
 *   Format Document re-aligns a whole file on request.
 * - **Never the layout-only path.** A canvas move rewrites the diagram's
 *   `erd_layout` value and nothing else ({@link editDiagramLayoutDbml},
 *   passed through unformatted), so a drag changes one span of the file and
 *   undoes as that one change.
 *
 * When the formatter refuses (a syntax error, or its own self-check — it
 * should never happen for text the splicers wrote), the unformatted text is
 * written and the reason logged at `info`.
 *
 * No `vscode`: Convert, `doctor`'s preview of it and the settle pass bundle
 * this into the CLI.
 */

import {
  editDiagramLayoutDbml as spliceLayout,
  editRelationshipsDbml as spliceRelationships,
  editSubjectAreaDbml as spliceSubjectArea,
  editTableDbml as spliceTable,
  formatDbml,
  isCanonicalDbml,
  renderNewSubjectAreaDbml as renderSubjectArea,
  renderNewTableDbml as renderTable,
} from '@erd-studio/core/dbml';
import type { DiagramLayoutEdit, EditTableDbmlOptions, NewSubjectAreaDbml, RelationshipsFileEdit, RenderNewTableDbmlOptions, SubjectAreaDbmlEdit } from '@erd-studio/core/dbml';
import type { SemanticTable } from '@erd-studio/core';

import { createLogger } from './logger';
import { linesOf, minimalLineEdits } from './lineDiff';

const log = createLogger('dbml');

/**
 * `text` in the canonical DBML layout. `file` names it in the log line when
 * the formatter declines; the text then comes back as it is.
 */
export function formatWrittenDbml(text: string, file: string): string {
  return formatWritten(text, file).text;
}

/** {@link formatWrittenDbml}, saying whether the text came back in the canonical layout (the formatter did not decline it). */
function formatWritten(text: string, file: string): { text: string; canonical: boolean } {
  const result = formatDbml(text);
  if (result.skipped) {
    const why = result.skipped === 'parse-errors'
      ? `${result.errors?.length ?? 0} syntax error${result.errors?.length === 1 ? '' : 's'}${result.errors?.[0] ? ` (first: line ${result.errors[0].line}: ${result.errors[0].message})` : ''}`
      : `its self-check failed${result.detail ? ` (${result.detail})` : ''}`;
    log.info(`${file} was written without formatting: ${why}.`);
    return { text, canonical: false };
  }
  return { text: result.text, canonical: true };
}

/**
 * `text` in the canonical layout, or `undefined` when the formatter declines
 * it; logs nothing. For comparing a file ERD Studio reads but does not write
 * (Convert's clash check), where {@link formatWrittenDbml}'s "was written"
 * line would report a write that never happened.
 */
export function canonicalDbml(text: string): string | undefined {
  const result = formatDbml(text);
  return result.skipped ? undefined : result.text;
}

/**
 * Texts this module last found or made in the canonical layout, most recent
 * last (#397). Whether a text is canonical depends on the text alone, so
 * an edit whose old text is one ERD Studio just wrote (the usual case: the
 * file it saved a moment ago) answers {@link isCanonical} without formatting
 * the whole file again, which on a 30,000-Ref relationships file is a
 * quarter of a second or more. A text the user or a save participant changed
 * is a different string and is formatted as before.
 */
const knownCanonical: string[] = [];
const KNOWN_CANONICAL_MAX = 8;

/** Remember `text` as in the canonical layout ({@link knownCanonical}). */
function rememberCanonical(text: string): void {
  const at = knownCanonical.indexOf(text);
  if (at !== -1) knownCanonical.splice(at, 1);
  knownCanonical.push(text);
  if (knownCanonical.length > KNOWN_CANONICAL_MAX) knownCanonical.shift();
}

/**
 * Note that `text` is in the canonical layout, as `isCanonicalDbml` found
 * it elsewhere (a parse worker's layout check, run after a diagram opens):
 * the next edit of a file holding exactly this text lays out only what it
 * touched instead of formatting the whole file first (#397). A text that is
 * not canonical must never be passed; the worker passes only one it checked.
 */
export function noteCanonicalDbml(text: string): void {
  rememberCanonical(text);
}

/** Whether `text` is already in the canonical layout (the formatter reads it and would change nothing). */
function isCanonical(text: string): boolean {
  if (knownCanonical.includes(text)) return true;
  const canonical = isCanonicalDbml(text);
  if (canonical) rememberCanonical(text);
  return canonical;
}

/** `text` with runs of white space as one space and none at either end: a line as the formatter sees it. */
const squeezed = (line: string): string => line.replace(/\s+/g, ' ').trim();

/**
 * `out` (an edit of `oldText`, which is in the canonical layout) with only
 * the lines the edit touched in that layout: each touched line is the
 * formatter's version of it, every other line keeps its bytes. A touched
 * line therefore lines up with its group when it fits the group's widths,
 * and a line that is now its group's longest does not re-pad the rest
 * (#275). When the formatter would add or remove lines (a settings list
 * split one per line, say), the lines cannot be paired and `out` comes back
 * as spliced.
 */
function formatTouchedLines(oldText: string, out: string, file: string): string {
  const whole = formatWritten(out, file);
  const formatted = linesOf(whole.text);
  const lines = linesOf(out);
  if (formatted.length !== lines.length) return out;
  const changed = changedLinesOf(oldText, out);
  if (changed === undefined) return out;
  const { touched } = changed;
  // Every untouched line must read the same in both (only its spacing may differ), or the pairing is off.
  for (let i = 0; i < lines.length; i++) {
    if (!touched.has(i) && squeezed(formatted[i]) !== squeezed(lines[i])) return out;
  }
  const result = lines.map((line, i) => (touched.has(i) ? formatted[i] : line)).join('');
  // The formatter's own output is canonical (it is idempotent): the next edit of this text need not check it.
  if (whole.canonical && result === whole.text) rememberCanonical(result);
  return result;
}

/**
 * The lines of `out` an edit of `oldText` wrote (`touched`, indexes into
 * `out`'s lines) and where it only removed lines (`cuts`: the index in `out`
 * of the line after each removal). Undefined when the edits cannot be paired
 * with whole lines (then {@link formatTouchedLines} keeps the splice).
 */
function changedLinesOf(oldText: string, out: string): { touched: Set<number>; cuts: number[] } | undefined {
  const oldLineAt = new Map<number, number>();
  let offset = 0;
  linesOf(oldText).forEach((line, i) => { oldLineAt.set(offset, i); offset += line.length; });
  oldLineAt.set(offset, oldLineAt.size);
  const touched = new Set<number>();
  const cuts: number[] = [];
  let shift = 0;
  for (const edit of minimalLineEdits(oldText, out)) {
    const first = oldLineAt.get(edit.start);
    const end = oldLineAt.get(edit.end);
    if (first === undefined || end === undefined) return undefined;
    const written = linesOf(edit.text).length;
    for (let i = 0; i < written; i++) touched.add(first + shift + i);
    if (written === 0) cuts.push(first + shift);
    shift += written - (end - first);
  }
  return { touched, cuts };
}

/** A relationships file at least this long has an edit's lines laid out by their paragraphs alone (#397). */
export const SLICE_MIN_LENGTH = 64 * 1024;

/** Test hook: `force` slices any known-canonical edit whatever its size or file; `never` never slices. */
let slicing: 'auto' | 'force' | 'never' = 'auto';
/** How many edits {@link formatTouchedParagraphs} laid out (for tests). */
let slicedEdits = 0;

/**
 * {@link formatTouchedLines} for an edit of a text known to be in the
 * canonical layout, formatting only the paragraphs the edit touched: the
 * runs of lines around its lines bounded by blank lines (#397). The
 * formatter aligns only lines with no blank line between them (format.ts,
 * F3 and F7), so a paragraph formats the same alone as in its file, and in
 * a canonical text every other paragraph is already as the formatter would
 * leave it. Undefined whenever that reasoning might not hold (a paragraph
 * that starts indented or on a blank line, one that does not format alone
 * to the same number of lines, a file with a multi-line string or a block
 * comment): the caller then formats the whole file as before, so the bytes
 * are always {@link formatTouchedLines}' (pinned by a differential test).
 */
function formatTouchedParagraphs(oldText: string, out: string): string | undefined {
  if (out.includes("'''") || out.includes('/*')) return undefined;
  const changed = changedLinesOf(oldText, out);
  if (changed === undefined) return out;
  const { touched, cuts } = changed;
  const lines = linesOf(out);
  // Only removals: nothing is laid out, but the lines around each cut are checked, so a result that is still
  // canonical is remembered for the next edit (as the whole-file path does).
  const blank = (line: string): boolean => line.trim() === '';
  const affected = [...new Set([...touched, ...cuts.flatMap((at) => [at - 1, at])])].filter((i) => i >= 0 && i < lines.length).sort((a, b) => a - b);
  if (affected.length === 0) return undefined;
  // A complete one-line Ref (canonical: the next line is blank or starts a statement) is laid out alone, as the
  // formatter aligns no Ref with another; a lone blank line between two top-level statements is kept as it is;
  // any other line takes its paragraph (the lines around it up to a blank line), where alignment groups end.
  const startsStatement = (at: number): boolean => at >= lines.length || blank(lines[at]) || !/^\s/.test(lines[at]);
  const oneLineRef = (at: number): boolean => /^Ref\b/.test(lines[at]) && !lines[at].includes('{') && startsStatement(at + 1);
  const loneBlank = (at: number): boolean => lines[at] === '\n' && at > 0 && at < lines.length - 1
    && !blank(lines[at - 1]) && !blank(lines[at + 1]) && !/^\s/.test(lines[at + 1]) && !/^[}\]]/.test(lines[at + 1]) && !/[{[]\s*$/.test(lines[at - 1]);
  const parts: Array<[number, number]> = [];
  for (const at of affected) {
    if (loneBlank(at)) continue;
    if (oneLineRef(at)) {
      parts.push([at, at]);
      continue;
    }
    let lo = at;
    let hi = at;
    while (lo > 0 && !blank(lines[lo - 1])) lo--;
    while (hi < lines.length - 1 && !blank(lines[hi + 1])) hi++;
    parts.push([lo, hi]);
  }
  // Overlapping parts become one.
  parts.sort((a, b) => a[0] - b[0]);
  const paragraphs: Array<[number, number]> = [];
  for (const [lo, hi] of parts) {
    const last = paragraphs[paragraphs.length - 1];
    if (last && lo <= last[1]) last[1] = Math.max(last[1], hi);
    else paragraphs.push([lo, hi]);
  }
  const laid: Array<{ lo: number; formatted: string[]; text: string }> = [];
  for (const [lo, hi] of paragraphs) {
    if (blank(lines[lo]) || blank(lines[hi]) || /^\s/.test(lines[lo])) return undefined;
    const part = lines.slice(lo, hi + 1);
    const result = formatDbml(part.join(''));
    if (result.skipped) return undefined;
    const formatted = linesOf(result.text);
    if (formatted.length !== part.length) return undefined;
    for (let i = 0; i < part.length; i++) {
      if (!touched.has(lo + i) && squeezed(formatted[i]) !== squeezed(part[i])) return undefined;
    }
    laid.push({ lo, formatted, text: result.text });
  }
  let canonical = true;
  for (const { lo, formatted, text } of laid) {
    for (let i = 0; i < formatted.length; i++) if (touched.has(lo + i)) lines[lo + i] = formatted[i];
    if (lines.slice(lo, lo + formatted.length).join('') !== text) canonical = false;
  }
  slicedEdits++;
  const text = lines.join('');
  // Every paragraph it laid out now reads as the formatter writes it: the next edit need not check the file.
  if (canonical) rememberCanonical(text);
  return text;
}

/** Test hook: forget every text found or made canonical ({@link knownCanonical}), as a new window starts. */
export function _forgetCanonicalForTest(): void {
  knownCanonical.splice(0);
}

/** Test hook: how the layout step runs (`auto` in the extension), and how many edits it sliced so far. */
export function _layoutSlicingForTest(mode?: 'auto' | 'force' | 'never'): number {
  if (mode !== undefined) slicing = mode;
  return slicedEdits;
}

/**
 * Test hook: an edit of the canonical `oldText` laid out by the whole-file
 * path and by the paragraph path (undefined when it declines), with no
 * memory read or written.
 */
export function _formatTouchedBothWaysForTest(oldText: string, out: string, file: string): { whole: string; paragraphs: string | undefined } {
  const kept = knownCanonical.splice(0);
  try {
    return { whole: formatTouchedLines(oldText, out, file), paragraphs: formatTouchedParagraphs(oldText, out) };
  } finally {
    knownCanonical.splice(0, knownCanonical.length, ...kept);
  }
}

/**
 * The edit's result. A new file is formatted. An edit changes only the lines
 * it touches, in every file: a no-op comes back as it was, a hand-laid file's
 * edit exactly as spliced, and in a file that was in the canonical layout
 * the touched lines take that layout ({@link formatTouchedLines}) while no
 * other line is re-padded.
 */
function finish(oldText: string | null, out: string, file: string, paragraphs = false): string {
  if (oldText === null) return formatWrittenDbml(out, file);
  if (out === oldText) return out;
  // A large relationships file ERD Studio found or wrote canonical: only the paragraphs the edit touched are laid out.
  const slice = slicing === 'force' || (slicing === 'auto' && paragraphs && out.length >= SLICE_MIN_LENGTH);
  if (slice && knownCanonical.includes(oldText)) {
    const laid = formatTouchedParagraphs(oldText, out);
    if (laid !== undefined) return laid;
  }
  if (!isCanonical(oldText)) return out;
  return formatTouchedLines(oldText, out, file);
}

/** A new table file (core's `renderNewTableDbml`, with the rows `options` gives), formatted. */
export function renderNewTableDbml(table: SemanticTable, options: RenderNewTableDbmlOptions = {}): string {
  return formatWrittenDbml(renderTable(table, options), `${table.name}.dbml`);
}

/** An edit of a table file (core's `editTableDbml`): only the lines it touches change ({@link finish}). */
export function editTableDbml(oldText: string, desired: SemanticTable, options: EditTableDbmlOptions = {}): string {
  return finish(oldText, spliceTable(oldText, desired, options), options.file ?? `${options.fileStem ?? desired.name}.dbml`);
}

/** A new relationships file (formatted) or an edit of one ({@link finish}): core's `editRelationshipsDbml`. */
export function editRelationshipsDbml(oldText: string | null, edit: RelationshipsFileEdit): string {
  return finish(oldText, spliceRelationships(oldText, edit), edit.filePath, true);
}

/** A new diagram file (core's `renderNewSubjectAreaDbml`), formatted. */
export function renderNewSubjectAreaDbml(input: NewSubjectAreaDbml): string {
  return formatWrittenDbml(renderSubjectArea(input), input.filePath);
}

/** An edit of a diagram file (core's `editSubjectAreaDbml`): only the lines it touches change ({@link finish}). */
export function editSubjectAreaDbml(oldText: string, edit: SubjectAreaDbmlEdit): string {
  return finish(oldText, spliceSubjectArea(oldText, edit), edit.filePath);
}

/**
 * A layout-only edit of a diagram (core's `editDiagramLayoutDbml`): only the
 * `erd_layout` value changes. Deliberately NOT formatted, so a drag never
 * re-lays the rest of a hand-written file and its undo is that one span.
 */
export function editDiagramLayoutDbml(oldText: string, edit: DiagramLayoutEdit): string {
  return spliceLayout(oldText, edit);
}
