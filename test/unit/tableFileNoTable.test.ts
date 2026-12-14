/**
 * A `.dbml` table file with no Table in it yet (#416): an empty file, or one
 * holding only comments, as a file started by hand is. It is told which Table
 * to write (named after its schema folder and file name), never to "move any
 * other Table"; a file with two Tables keeps that advice. Telemetry counts it
 * apart (`tableFileNoTable`, beside `modelFileDbmlNotOneTable`).
 */

import { describe, expect, it } from 'vitest';

import { parseTableDbml } from '@erd-studio/core/dbml';
import { tableFileErrorNotice } from '../../src/commands/openModelFile';
import { describeUnreadable, unreadableHint, type UnreadableTableFile } from '../../src/cli/diff';
import { describeTableFileError } from '../../src/services/logicalModelService';
import { noTableDeclaration } from '../../src/services/tableFileNoTable';
import { tableFileDetailCode, tableFileNoTableFeature } from '../../src/services/telemetryCanvas';
import { FEATURES } from '../../src/services/telemetryPayload';
import { TableDbmlError } from '@erd-studio/core';

const FILE = '/p/.erd-studio/gold/tables/sales/fct_order.dbml';

/** The host's error for `text` read as `fct_order.dbml`, as the service builds it (core's reading, then its classification). */
function hostError(text: string, schema?: string) {
  const reading = parseTableDbml(text, 'fct_order', schema !== undefined ? { schemaFolder: schema } : {});
  if (reading.ok) throw new Error('expected a failure');
  const { code, line, noTable } = reading.error;
  const rule = code?.startsWith('structure:') ? code.slice('structure:'.length) : undefined;
  const err = new TableDbmlError(reading.error.message, {
    ...(rule ? { rule: rule as 'notOneTable' } : {}), ...(line !== undefined ? { line } : {}), ...(noTable ? { noTable } : {}),
  });
  const error = describeTableFileError('fct_order', FILE, err);
  return error.noTable && schema !== undefined ? { ...error, schema } : error;
}

describe('the warning for a table file with no Table yet (#416)', () => {
  const NO_TABLE = 'fct_order.dbml has no Table in it yet, so it isn\'t shown on the diagram. '
    + 'Write one as Table sales.fct_order { … }, named after its schema folder and file name, or delete the file.';

  it.each([
    ['an empty file', ''],
    ['white space', '\n\n  \n'],
    ['a comment', '// fct_order: to be written\n'],
    ['a block comment', '/*\n  later\n*/\n'],
  ])('%s is told to write the Table its path asks for', (_label, text) => {
    expect(tableFileErrorNotice(hostError(text, 'sales'))).toBe(NO_TABLE);
  });

  it('names the Table as the file alone when the file is in no schema folder', () => {
    expect(tableFileErrorNotice({ ...hostError('', undefined), filePath: '/p/.erd-studio/tables/fct_order.dbml' })).toBe(
      'fct_order.dbml has no Table in it yet, so it isn\'t shown on the diagram. '
      + 'Write one as Table fct_order { … }, named after the file, or delete the file.',
    );
  });

  it('quotes a schema or a name DBML would not read bare', () => {
    expect(noTableDeclaration('fct order', 'my-schema')).toBe('Table "my-schema"."fct order" { … }');
    expect(noTableDeclaration('fct_order', 'sales')).toBe('Table sales.fct_order { … }');
  });

  it('keeps today\'s sentence for two Tables', () => {
    expect(tableFileErrorNotice(hostError('Table sales.fct_order {\n  id int\n}\nTable sales.other {\n  id int\n}\n', 'sales'))).toBe(
      'fct_order.dbml has a DBML error on line 4 and can\'t be shown on the diagram. '
      + 'Tip: a table file holds exactly one Table. Move any other Table to its own file.',
    );
  });

  it('keeps today\'s sentence when an older core sends no noTable', () => {
    expect(tableFileErrorNotice({ filePath: FILE, kind: 'dbmlStructure', code: 'structure:notOneTable' }))
      .toContain('Move any other Table to its own file.');
  });
});

describe('the CLI hint for a table file with no Table yet (#416)', () => {
  const unreadable = (u: Partial<UnreadableTableFile>): UnreadableTableFile =>
    ({ name: 'fct_order', file: '.erd-studio/gold/tables/sales/fct_order.dbml', kind: 'dbmlStructure', code: 'structure:notOneTable', message: 'm', ...u }) as UnreadableTableFile;

  it('names the Table to write', () => {
    expect(unreadableHint(unreadable({ noTable: true, schema: 'sales' }))).toBe(
      'the file has no Table in it yet — write one as Table sales.fct_order { … }, named after its schema folder and file name, or delete the file',
    );
    expect(describeUnreadable(unreadable({ noTable: true, schema: 'sales' }), 'doctor')).toBe(
      'fct_order.dbml: the file has no Table in it yet — write one as Table sales.fct_order { … }, named after its schema folder and file name, or delete the file',
    );
  });

  it('keeps the two-Tables advice', () => {
    expect(unreadableHint(unreadable({ line: 4 }))).toBe('a table file holds exactly one Table — move any other Table to its own file');
  });
});

describe('telemetry: tableFileNoTable (#416)', () => {
  it('is a feature, counted only for a file with no Table', () => {
    expect(FEATURES).toContain('tableFileNoTable');
    const none = hostError('// later\n', 'sales');
    expect(tableFileDetailCode(none.kind, none.code)).toBe('modelFileDbmlNotOneTable');
    expect(tableFileNoTableFeature(none)).toBe('tableFileNoTable');
    expect(tableFileNoTableFeature(hostError('', 'sales'))).toBe('tableFileNoTable');
    const two = hostError('Table t {\n  id int\n}\nTable u {\n  id int\n}\n', 'sales');
    expect(tableFileDetailCode(two.kind, two.code)).toBe('modelFileDbmlNotOneTable');
    expect(tableFileNoTableFeature(two)).toBeUndefined();
    expect(tableFileNoTableFeature({ kind: 'read' })).toBeUndefined();
    expect(tableFileNoTableFeature({ kind: 'dbmlStructure', code: 'structure:nameMismatch', noTable: true })).toBeUndefined();
    expect(tableFileNoTableFeature({ kind: 'yamlOther', noTable: true })).toBeUndefined();
  });
});
