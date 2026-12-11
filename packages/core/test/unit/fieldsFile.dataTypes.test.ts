/**
 * fields.yml's `data_types:` (#421): the column types a project offers, read
 * into the optional `FieldList.dataTypes`. A file without the section reads
 * exactly as before, and a bad entry costs only itself.
 */
import { describe, it, expect } from 'vitest';

import { cleanDataTypeText, STARTING_FIELD_LIST } from '../../src/fields';
import { FIELDS_FILE_PROBLEM_CODES, parseFieldsText, renderFieldsText } from '../../src/fieldsFile';
import { parseTableDbml } from '../../src/dbml/readTable';
import { renderNewTableDbml } from '../../src/dbml/writeTable';

describe('fields.yml data_types', () => {
  it('reads a map of name to type, in file order, beside the rest of the file', () => {
    const { list, problems } = parseFieldsText(
      'version: 1\ntables:\n  - grain\ndata_types:\n  short_string: varchar(10)\n  long_string: varchar(255)\n  money: decimal(18,2)\n',
    );
    expect(problems).toEqual([]);
    expect(list.dataTypes).toEqual([
      { name: 'short_string', type: 'varchar(10)' },
      { name: 'long_string', type: 'varchar(255)' },
      { name: 'money', type: 'decimal(18,2)' },
    ]);
    expect(list.tables.map((d) => d.key)).toEqual(['grain']);
    expect(list.columns).toEqual(STARTING_FIELD_LIST.columns);
  });

  it('reads a list: a type on its own is its own name, a one-pair map names it', () => {
    const { list, problems } = parseFieldsText('data_types:\n  - decimal(18,2)\n  - short_string: varchar(10)\n  - double precision\n');
    expect(problems).toEqual([]);
    expect(list.dataTypes).toEqual([
      { name: 'decimal(18,2)', type: 'decimal(18,2)' },
      { name: 'short_string', type: 'varchar(10)' },
      { name: 'double precision', type: 'double precision' },
    ]);
  });

  it('a file without the section has no dataTypes property at all', () => {
    for (const text of ['', 'version: 1\n', 'tables:\n  - grain\n', 'not: [valid']) {
      expect('dataTypes' in parseFieldsText(text).list, text).toBe(false);
    }
  });

  it.each(['data_types:\n', 'data_types: {}\n', 'data_types: []\n', 'data_types: ~\n'])('an empty section (%j) lists none, without a problem', (text) => {
    const { list, problems } = parseFieldsText(text);
    expect(problems).toEqual([]);
    expect('dataTypes' in list).toBe(false);
  });

  it('a section that is neither a map nor a list is reported and ignored', () => {
    const { list, problems } = parseFieldsText('tables:\n  - grain\ndata_types: varchar\n');
    expect(problems.map((p) => [p.code, p.severity, p.line])).toEqual([['fieldsSectionInvalid', 'error', 3]]);
    expect('dataTypes' in list).toBe(false);
    expect(list.tables.map((d) => d.key)).toEqual(['grain']);
  });

  it('skips only the entry that does not read, and says which line', () => {
    const { list, problems } = parseFieldsText(
      [
        'data_types:',
        '  ok: varchar(10)',
        '  no_type:',
        '  nested: { a: 1 }',
        '  listed: [a, b]',
        '  "two\\nlines": int',
        '  multi: "a\\nb"',
        '  count: 255',
        '  flag: true',
        '  padded: "  char(3)  "',
        '',
      ].join('\n'),
    );
    expect(list.dataTypes).toEqual([
      { name: 'ok', type: 'varchar(10)' },
      { name: 'count', type: '255' },
      { name: 'flag', type: 'true' },
      { name: 'padded', type: 'char(3)' },
    ]);
    expect(problems.map((p) => [p.code, p.line, p.key])).toEqual([
      ['fieldsDataTypeInvalid', 3, 'no_type'],
      ['fieldsDataTypeInvalid', 4, 'nested'],
      ['fieldsDataTypeInvalid', 5, 'listed'],
      ['fieldsDataTypeInvalid', 6, undefined],
      ['fieldsDataTypeInvalid', 7, 'multi'],
    ]);
    expect(problems.every((p) => p.severity === 'error')).toBe(true);
    expect(FIELDS_FILE_PROBLEM_CODES).toContain('fieldsDataTypeInvalid');
  });

  it('uses the first of two list entries with one name', () => {
    const { list, problems } = parseFieldsText('data_types:\n  - id: int\n  - id: bigint\n  - int\n  - int\n');
    expect(list.dataTypes).toEqual([{ name: 'id', type: 'int' }, { name: 'int', type: 'int' }]);
    expect(problems.map((p) => [p.code, p.line, p.key])).toEqual([
      ['fieldsDataTypeInvalid', 3, 'id'],
      ['fieldsDataTypeInvalid', 5, 'int'],
    ]);
  });

  it('with every entry skipped, there is no list (the editor offers its built-in types)', () => {
    const { list, problems } = parseFieldsText('data_types:\n  a:\n  b: [x]\n');
    expect('dataTypes' in list).toBe(false);
    expect(problems).toHaveLength(2);
  });

  it('counts against the reading budgets like the rest of the file', () => {
    const big = `data_types:\n${Array.from({ length: 500 }, (_, i) => `  t${i}: varchar(${i})`).join('\n')}\n`;
    expect(parseFieldsText(big, { maxNodes: 100 }).problems.map((p) => p.code)).toEqual(['fieldsYamlInvalid']);
    expect(parseFieldsText(big).list.dataTypes).toHaveLength(500);
  });

  it('renderFieldsText writes the list back as the same list, and nothing for a list without one', () => {
    const { list } = parseFieldsText('data_types:\n  short_string: varchar(10)\n  "255": int\n  money: decimal(18,2)\n  a: "b: c"\n');
    expect(parseFieldsText(renderFieldsText(list))).toEqual({ list, problems: [] });
    expect(renderFieldsText(STARTING_FIELD_LIST)).not.toContain('data_types');
  });

  it('every listed type is written to a table file and read back as itself', () => {
    const types = ['varchar(10)', 'decimal(18,2)', 'decimal(18, 2)', 'double precision', 'timestamp with time zone', 'array<struct<a:int,b:string>>', 'varchar(10)[]'];
    const yml = `data_types:\n${types.map((t) => `  - ${JSON.stringify(t)}`).join('\n')}\n`;
    const listed = parseFieldsText(yml).list.dataTypes ?? [];
    expect(listed.map((t) => t.type)).toEqual(types);
    for (const { type } of listed) {
      const text = renderNewTableDbml({ name: 't', schema: 'gold', columns: [{ name: 'c', dataType: type, description: '' }] } as never);
      const read = parseTableDbml(text, 't', { schemaFolder: 'gold' });
      expect(read.ok && read.table.columns?.[0]?.dataType, type).toBe(type);
    }
  });
});

describe('cleanDataTypeText', () => {
  it('trims, and refuses nothing, a line break or a control character', () => {
    expect(cleanDataTypeText('  decimal(18, 2) ')).toBe('decimal(18, 2)');
    expect(cleanDataTypeText('double precision')).toBe('double precision');
    for (const bad of ['', '   ', 'a\nb', 'a\rb', 'a\tb', 'a\u0000b', 'a\u2028b']) expect(cleanDataTypeText(bad), JSON.stringify(bad)).toBeUndefined();
  });
});
