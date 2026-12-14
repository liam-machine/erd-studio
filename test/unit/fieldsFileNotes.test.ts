/**
 * #423: a mistake in fields.yml is said on the canvas (the "not shown" strip),
 * from the reader's own problems: which file and line, what is not in use,
 * the reader's reason, and for an unquoted `struct<a: int>` under
 * `data_types:` how to write it. `doctor` gives the same hint.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { parseFieldsText, type FieldsFileProblem } from '@erd-studio/core';

import { summariseFields } from '../../src/cli/fieldFindings';
import { quotedDataTypeHint } from '../../src/services/fieldsFileHint';
import { readFieldsFile } from '../../src/services/fieldsService';
import { collectFilesNotShown, fieldsFileNotes } from '../../src/services/filesNotShown';
import { isFileNote } from '../../src/types/filesNotShown';

const shown = (rel: string): string => `.erd-studio/${rel}`;
const HINT = 'A type such as struct<a: int> needs quotes: address: "struct<street: string, city: string>".';

/** The note for `text`, read the way the extension reads it. */
function notesFor(text: string) {
  const { problems } = parseFieldsText(text);
  return fieldsFileNotes({ file: 'fields.yml', problems, text }, shown);
}

describe('quotedDataTypeHint', () => {
  const broken = 'version: 1\ndata_types:\n  short_string: varchar(10)\n  address: struct<street: string, city: string>\n';

  it('names the entry and writes it quoted, at the line the reader gives', () => {
    const { problems } = parseFieldsText(broken);
    expect(problems[0]).toMatchObject({ code: 'fieldsYamlInvalid', line: 4 });
    expect(quotedDataTypeHint(broken, 4)).toBe(HINT);
  });

  it.each([
    ['CRLF line ends and a BOM', '﻿data_types:\r\n  address: struct<street: string, city: string>\r\n', 2],
    ['a comment after the section key and between entries', 'data_types:   # ours\n# a note\n\n  address: struct<street: string, city: string>  # the address\n', 4],
    ['a list entry', 'data_types:\n  - address: struct<street: string, city: string>\n', 2],
  ])('still finds it with %s', (_name, text, line) => {
    expect(quotedDataTypeHint(text, line)).toBe(HINT);
  });

  it.each([
    ['a line outside data_types:', 'columns:\n  - key: pii\n    label: a: b\n', 3],
    ['a value already quoted', 'data_types:\n  address: "struct<a: int>"\n', 2],
    ['a value with no colon and space', 'data_types:\n  money: decimal(18,2)\n', 2],
    ['the section key itself', 'data_types: a: b\n', 1],
    ['a tab before the entry (another mistake)', 'data_types:\n\taddress: struct<a: int>\n', 2],
    ['no line', broken, undefined],
    ['a line past the end', broken, 40],
    ['no text', undefined, 4],
  ])('says nothing for %s', (_name, text, line) => {
    expect(quotedDataTypeHint(text, line)).toBeUndefined();
  });
});

describe('fieldsFileNotes', () => {
  it('a file that is not YAML: what is not in use, the reason without the column, and the hint', () => {
    expect(notesFor('data_types:\n  short_string: varchar(10)\n  address: struct<street: string, city: string>\n')).toEqual([{
      code: 'fieldsFileNotRead',
      message: ".erd-studio/fields.yml has a mistake on line 3, so this project's own fields and data types are not in use: "
        + 'the built-in ones are shown until it is fixed. The file is not valid YAML (Nested mappings are not allowed in compact mappings). '
        + HINT,
      file: '.erd-studio/fields.yml',
      line: 3,
    }]);
  });

  it('a YAML mistake that is not a data type gets no quoting hint', () => {
    const [note] = notesFor('tables:\n  - grain\n bad\n');
    expect(note.code).toBe('fieldsFileNotRead');
    expect(note.message).not.toContain('needs quotes');
  });

  it('git conflict markers: keep one side of each', () => {
    expect(notesFor('tables:\n<<<<<<< HEAD\n  - grain\n=======\n  - purpose\n>>>>>>> theirs\n')).toEqual([{
      code: 'fieldsFileNotRead',
      message: ".erd-studio/fields.yml has unresolved git merge conflicts, so this project's own fields and data types are not in use. Keep one side of each.",
      file: '.erd-studio/fields.yml',
      line: 2,
    }]);
  });

  it('one note per error, in the reader\'s words at its line; warnings make none', () => {
    const notes = notesFor('version: 1\ntables:\n  - grain\n  - purpse\n  - key: Bad-Key\ndata_types:\n  - money: decimal(18,2)\n  - money: numeric\n');
    expect(notes.map((n) => n.code)).toEqual(['fieldsFileProblem', 'fieldsFileProblem']);
    expect(notes.map((n) => n.line)).toEqual([5, 8]);
    expect(notes[1].message).toBe('.erd-studio/fields.yml, line 8: money is listed twice under data_types:. The first one is used; remove the other.');
    for (const note of notes) expect(isFileNote(note)).toBe(true);
  });

  it('a file that reads cleanly, or holds only warnings, has no note', () => {
    expect(notesFor('tables:\n  - grain\ndata_types:\n  short_string: varchar(10)\n')).toEqual([]);
    expect(notesFor('tables:\n  - purpse\n')).toEqual([]);
  });

  it('a fields.yml that could not be read as text has nothing to open', () => {
    const problem: FieldsFileProblem = { code: 'fieldsYamlInvalid', severity: 'error', message: 'fields.yml is not a file. The starting set is used.' };
    expect(fieldsFileNotes({ file: 'fields.yml', problems: [problem] }, shown)).toEqual([{
      code: 'fieldsFileNotRead',
      message: ".erd-studio/fields.yml has a mistake, so this project's own fields and data types are not in use: the built-in ones are shown until it is fixed. fields.yml is not a file.",
    }]);
  });

  it('collectFilesNotShown lists them, and none without a fields.yml', () => {
    const base = { importDrift: [], canAddImports: false, memberTables: [], relationshipsFiles: [], unreadFiles: [], shown };
    expect(collectFilesNotShown(base)).toEqual([]);
    const { problems } = parseFieldsText('tables: [\n');
    expect(collectFilesNotShown({ ...base, fieldsFile: { file: 'fields.yml', problems, text: 'tables: [\n' } }).map((n) => n.code)).toEqual(['fieldsFileNotRead']);
  });
});

describe('doctor', () => {
  it('gives the same quoting hint, and only for that mistake', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-fields-hint-'));
    try {
      fs.writeFileSync(path.join(root, 'fields.yml'), 'data_types:\n  address: struct<street: string, city: string>\n');
      const summary = summariseFields(readFieldsFile(root), '.erd-studio/fields.yml', []);
      expect(summary.problems[0]).toMatchObject({ code: 'fieldsYamlInvalid', line: 2 });
      expect(summary.problems[0].message.endsWith(` ${HINT}`)).toBe(true);
      fs.writeFileSync(path.join(root, 'fields.yml'), 'tables: [\n');
      expect(summariseFields(readFieldsFile(root), '.erd-studio/fields.yml', []).problems[0].message).not.toContain('needs quotes');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
