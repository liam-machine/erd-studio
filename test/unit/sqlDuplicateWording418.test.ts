/**
 * #418: a table defined twice says whether its second definition differs.
 *
 * The first definition is still kept (the files cannot say whether a second
 * one is a later version or another database's table), but:
 *  - a second definition that differs is a problem that names the definition
 *    kept and the one left out, each with its file and line, says how they
 *    differ (columns, or the rest of the statement) and how to use the other;
 *  - the same statement again (a backup, one script in two folders) loses
 *    nothing: it is read once, noted, and never a problem, so an import whose
 *    only repeats are copies is not `Partial` and puts up no banner;
 *  - the draft's banner counts each table once and says how it differs.
 *
 * Red on origin/develop ee89e34b, where every repeat reads `is defined twice
 * (also in …); the first definition is kept.` and makes the import Partial.
 */

import { describe, expect, it } from 'vitest';

import { sqlPartialNotice } from '../../src/commands/importSqlDdl';
import { ledgerImportOutcome } from '../../src/services/importOutcomeTelemetry';
import { buildImportReportView } from '../../src/services/importReport';
import { sqlDialectReading, type SqlDdlToDbmlResult, type SqlDialect } from '../../src/services/sqlDdlImport';
import { columnDifferences, sameColumns, type TableColumns } from '../../src/services/sqlDdlModel';
import { sqlDdlToDbml } from '../../src/services/sqlImportEngine';

type Ok = Extract<SqlDdlToDbmlResult, { ok: true }>;

function convert(files: Record<string, string>, dialect: SqlDialect = 'postgres'): Ok {
  const r = sqlDdlToDbml({ dialect, files: Object.entries(files).map(([name, text]) => ({ name, text })) });
  if (!r.ok) throw new Error(`did not convert: ${JSON.stringify(r.problems)}`);
  return r;
}

const ORDERS = 'CREATE TABLE orders (\n  id int PRIMARY KEY,\n  total numeric(10,2)\n);\n';
const ORDERS_V2 = 'CREATE TABLE orders (\n  id int PRIMARY KEY,\n  total numeric(10,2),\n  customer_id int\n);\n';
const CUSTOMERS = 'CREATE TABLE customers (id int PRIMARY KEY, name text);\n';

describe('#418 a differing second definition says it differs, and where each one is', () => {
  it('different columns: the problem names the kept file and line, the left-out one, what differs and how to use the other', () => {
    const r = convert({ 'schema.sql': `${CUSTOMERS}${ORDERS}`, 'v2/schema.sql': ORDERS_V2 });
    expect(r.problems).toEqual([expect.objectContaining({
      kind: 'duplicateTable', cause: 'duplicate', file: 'v2/schema.sql', line: 1, table: 'orders',
      keptAt: { file: 'schema.sql', line: 2 },
      duplicate: { same: false, defaultSchema: true },
      message: 'Table orders is defined twice with different columns: the one at schema.sql, line 2, is kept and this one is left out '
        + '(this one adds customer_id). If they are two tables, or to use this one, import its file on its own.',
    })]);
    // The report's line (the ledger) says the same, at the definition left out.
    const entry = r.ledger.find((e) => e.cause === 'duplicate');
    expect(entry).toMatchObject({
      outcome: 'problem', unit: 'table', what: 'table defined twice', where: { file: 'v2/schema.sql', line: 1, table: 'orders' },
      detail: 'left out, the one at schema.sql, line 2, is kept: this one adds customer_id',
    });
    // The table on the canvas is the first definition.
    expect(r.dbml).not.toContain('customer_id');
    expect(ledgerImportOutcome(r.ledger)).toBe('partial');
  });

  it('the same columns in a different statement (a foreign key only one has) is still a problem, never a silent copy', () => {
    const r = convert({
      'a.sql': `${CUSTOMERS}CREATE TABLE orders (id int PRIMARY KEY, customer_id int);\n`,
      'b.sql': 'CREATE TABLE orders (id int PRIMARY KEY, customer_id int REFERENCES customers (id));\n',
    });
    expect(r.copies).toBeUndefined();
    expect(r.problems).toEqual([expect.objectContaining({ kind: 'duplicateTable', duplicate: { same: true, defaultSchema: true } })]);
    expect(r.problems[0].message).toBe('Table orders is defined twice: the one at a.sql, line 2, is kept and this one is left out. '
      + 'The columns match, but not the rest (keys, defaults or notes). If they are two tables, or to use this one, import its file on its own.');
    expect(r.ledger.find((e) => e.cause === 'duplicate')?.detail).toBe('left out, the one at a.sql, line 2, is kept: same columns, other keys, defaults or notes');
    expect(ledgerImportOutcome(r.ledger)).toBe('partial');
  });

  it('a quoted name in another case is not a copy (it may be another table)', () => {
    const r = convert({ 'a.sql': 'CREATE TABLE "Orders" (id int);\n', 'b.sql': 'CREATE TABLE "orders" (id int);\n' });
    expect(r.copies).toBeUndefined();
    expect(r.problems.map((p) => p.kind)).toEqual(['duplicateTable']);
  });

  it('a type, NOT NULL, a missing column and the primary key are each named', () => {
    const r = convert({
      'a.sql': 'CREATE TABLE t (id int PRIMARY KEY, a int, b text, fax text);\n',
      'b.sql': 'CREATE TABLE t (id bigint, a int NOT NULL, b text, PRIMARY KEY (id, a));\n',
    });
    expect(r.ledger.find((e) => e.cause === 'duplicate')?.detail)
      .toBe('left out, the one at a.sql, line 1, is kept: this one lacks fax; id is bigint, not int; a is NOT NULL; primary key (id, a), not (id)');
  });
});

describe('#418 the same statement again is read once, never a problem', () => {
  it('a copy in a backup folder: no problem, a skipped entry naming the kept one, one note, not Partial', () => {
    const r = convert({ 'schema.sql': `${CUSTOMERS}${ORDERS}`, 'backup/schema.sql': `${CUSTOMERS}${ORDERS.replace(/\n {2}/g, '\n    ')}` });
    expect(r.problems).toEqual([]);
    expect(r.copies).toBe(2);
    expect(r.ledger.filter((e) => e.cause === 'duplicate')).toEqual([
      expect.objectContaining({ outcome: 'skipped', unit: 'table', what: 'table defined twice', where: { file: 'backup/schema.sql', line: 1, table: 'customers' }, detail: 'the same statement as at schema.sql, line 1: read once' }),
      expect.objectContaining({ outcome: 'skipped', unit: 'table', what: 'table defined twice', where: { file: 'backup/schema.sql', line: 2, table: 'orders' }, detail: 'the same statement as at schema.sql, line 2: read once' }),
    ]);
    expect(r.notes).toContain('customers and orders are each defined more than once by the same statement; each is read once.');
    // Never "no tables in it": the backup's statements were read.
    expect(r.skipped.join('\n')).not.toContain('backup/schema.sql: no tables');
    expect(ledgerImportOutcome(r.ledger)).toBe('clean');
    expect(sqlPartialNotice(r)).toBeUndefined();
    // The dialect pick reads the two tables as all of them (the quick path's "whole" reading).
    const reading = sqlDialectReading('postgres', r);
    expect([reading.tablesRead, reading.tablesFound]).toEqual([2, 2]);
    // Counted: imported + reported = found (the copies are reported by their skipped entries).
    expect(r.tablesFound).toBe(4);
  });

  it('the Import Report lists the copy under Skipped and the differing one under Not imported', () => {
    const r = convert({ 'a.sql': `${CUSTOMERS}${ORDERS}`, 'b.sql': `${CUSTOMERS}${ORDERS_V2}` });
    const view = buildImportReportView({ source: 'sql', status: 'draft', title: 'Import SQL DDL', at: 0, ledger: r.ledger });
    const items = (id: string): string[] => view.sections.find((s) => s.id === id)?.groups.flatMap((g) => g.items.map((i) => `${i.name} ${i.detail}`)) ?? [];
    expect(items('skipped')).toContain('customers the same statement as at a.sql, line 1: read once');
    expect(items('notImported')).toContain('orders left out, the one at a.sql, line 2, is kept: this one adds customer_id');
  });

  it('a copy whose table a later DROP TABLE removes is not named in the note', () => {
    const r = convert({ 'a.sql': `${CUSTOMERS}${ORDERS}`, 'b.sql': `${ORDERS}DROP TABLE orders;\n` });
    expect(r.copies).toBe(1);
    expect(r.notes.join('\n')).not.toContain('orders');
  });
});

describe('#418 the draft banner', () => {
  it('copies only: no banner', () => {
    expect(sqlPartialNotice(convert({ 'a.sql': ORDERS, 'b.sql': ORDERS }))).toBeUndefined();
  });

  it('differing only: says different columns and how to use the other', () => {
    expect(sqlPartialNotice(convert({ 'a.sql': ORDERS, 'b.sql': ORDERS_V2 })))
      .toBe('1 table is defined twice with different columns (the first definition is kept; to use the other, import its file on its own); Show details lists it.');
  });

  it('both: the differing table and the copy, each said apart', () => {
    expect(sqlPartialNotice(convert({ 'a.sql': `${CUSTOMERS}${ORDERS}`, 'b.sql': `${CUSTOMERS}${ORDERS_V2}` })))
      .toBe('1 table is defined twice with different columns (the first definition is kept; to use the other, import its file on its own); '
        + '1 repeated definition is the same statement as the first (read once); Show details lists them.');
  });

  it('one table defined three times counts as one table', () => {
    const v3 = ORDERS_V2.replace('customer_id int', 'customer_id bigint');
    expect(sqlPartialNotice(convert({ 'a.sql': ORDERS, 'b.sql': ORDERS_V2, 'c.sql': v3 })))
      .toBe('1 table is defined more than once with different columns (the first definition is kept; to use another, import its file on its own); Show details lists them.');
  });

  it('same columns but another statement: "differently"', () => {
    expect(sqlPartialNotice(convert({ 'a.sql': 'CREATE TABLE t (id int);\n', 'b.sql': 'CREATE TABLE public.t (id int);\n' })))
      .toBe('1 table is defined twice differently (the first definition is kept; to use the other, import its file on its own); Show details lists it.');
  });

  it('a copy beside a table that could not be read is counted out of the tables found', () => {
    expect(sqlPartialNotice(convert({ 'a.sql': `${CUSTOMERS}${ORDERS}CREATE TABLE broken (id int,, x int);\n`, 'b.sql': ORDERS })))
      .toBe('1 of 3 tables could not be read; 1 repeated definition is the same statement as the first (read once); Show details lists them.');
  });
});

describe('#418 columnDifferences is empty exactly when sameColumns', () => {
  const t = (fields: Array<[string, string, boolean?, boolean?]>, primaryKey?: string[]): TableColumns => ({
    fields: fields.map(([name, type, notNull = false, pk = false]) => ({ name, type, notNull, pk })),
    ...(primaryKey ? { primaryKey } : {}),
  });
  const cases: Array<[TableColumns, TableColumns]> = [
    [t([['id', 'int', false, true]]), t([['ID', 'INT', true, true]])],
    [t([['id', 'int']]), t([['id', 'integer']])],
    [t([['a', 'int'], ['b', 'int']]), t([['b', 'int'], ['a', 'int']])],
    [t([['a', 'int']]), t([['a', 'int'], ['b', 'int']])],
    [t([['a', 'int']], ['a']), t([['a', 'int']])],
    [t([['a', 'int'], ['A', 'int']]), t([['a', 'int'], ['b', 'int']])],
    [t([['a', 'varchar (5)']]), t([['a', 'VARCHAR(5)']])],
  ];
  it.each(cases.map((c, i) => [i, ...c] as const))('case %i', (_i, a, b) => {
    expect(columnDifferences(a, b).length === 0).toBe(sameColumns(a, b));
    expect(columnDifferences(b, a).length === 0).toBe(sameColumns(b, a));
  });
});

describe('#418 the messages stay short', () => {
  it('a long list of differences is cut, so a problem message never echoes a wall of the file', () => {
    const cols = (prefix: string): string => Array.from({ length: 40 }, (_, i) => `${prefix}_column_with_a_long_name_${i} int`).join(', ');
    const r = convert({ 'a.sql': `CREATE TABLE t (id int, ${cols('a')});\n`, 'b.sql': `CREATE TABLE t (id bigint, ${cols('b')});\n` });
    expect(r.problems[0].message.length).toBeLessThanOrEqual(300);
    expect(r.problems[0].message).toMatch(/\(this one adds b_column_with_a_long_name_0, .*…\)\. If they are two tables/);
    // The report's line names the first few, then how many more.
    expect(r.ledger.find((e) => e.cause === 'duplicate')?.detail).toMatch(/adds b_column_with_a_long_name_0, b_column_with_a_long_name_1, b_column_with_a_long_name_2 and 37 more/);
  });
});
