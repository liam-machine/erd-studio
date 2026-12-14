/**
 * The one hint ERD Studio adds to a fields.yml that does not read (#423): a
 * data type with a colon and a space in it (`struct<street: string>`)
 * breaks the YAML unless it is quoted, and the reader's own reason ("Nested
 * mappings are not allowed in compact mappings") does not say so.
 *
 * This reads nothing and decides nothing about the file: core's reader
 * (`parseFieldsText`) has already said the file is not YAML and on which
 * line. Given that line, this only looks at its text, and says "quote it"
 * when the line is an entry under `data_types:` whose plain value holds
 * `: `. Shared by the canvas's "not shown" note (`filesNotShown.ts`) and
 * `doctor` (`src/cli/fieldFindings.ts`), so both say the same. No `vscode`.
 */

/** The top-level key whose entries are data types (core's `DATA_TYPES`). */
const DATA_TYPES_KEY = /^data_types[ \t]*:[ \t]*(#.*)?$/;

/** An entry line: indented with spaces (or a `- ` list item), a plain name, `: `, then its value. */
const ENTRY_LINE = /^( *)(- +)?([^\s#'"\-[{][^:#]*?)[ \t]*:[ \t]+(.+)$/;

/**
 * The quoting hint for line `line` (1-based) of a fields.yml's `text`, or
 * undefined when that line is not a `data_types:` entry with an unquoted
 * `: ` in its value. `text` may carry a BOM and CRLF line ends.
 */
export function quotedDataTypeHint(text: string | undefined, line: number | undefined): string | undefined {
  if (text === undefined || line === undefined || !Number.isInteger(line) || line < 1) return undefined;
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const at = lines[line - 1];
  if (at === undefined) return undefined;
  const entry = ENTRY_LINE.exec(at);
  // A top-level key (no indent, no dash) is not an entry; a tab before it is another mistake.
  if (!entry || (entry[1] === '' && entry[2] === undefined)) return undefined;
  const name = entry[3].trim();
  const value = entry[4].replace(/[ \t]+#.*$/, '').trim();
  // Quoted, a flow collection, or no `: ` inside: not the mistake this hint is about.
  if (value === '' || /^['"[{|>&*!]/.test(value) || !/:[ \t]/.test(value) || value.includes('"')) return undefined;
  // The section the line is in: the nearest line above it that starts at column 0 (comments and blanks skipped).
  for (let i = line - 2; i >= 0; i--) {
    const above = lines[i];
    if (/^\s*(#.*)?$/.test(above)) continue;
    if (/^\s/.test(above)) continue;
    if (!DATA_TYPES_KEY.test(above)) return undefined;
    return `A type such as struct<a: int> needs quotes: ${name}: "${value}".`;
  }
  return undefined;
}
