/**
 * Follow-up to #418: the start suggestion's table count ("ERD Studio found
 * CREATE TABLE scripts in this folder (N tables)") counts the tables the
 * scripts define, as the importer tells them apart (schema and name, case
 * aside), not their CREATE TABLE statements. A backup copy of a script, or a
 * second version of a table, is not another table.
 *
 * Red on origin/develop d8ae213c, where a schema.sql, its backup copy and a
 * v2 of one table count 5 tables for 2.
 */

import { describe, expect, it } from 'vitest';

import { detectImportFindings, type DetectImportIo } from '../../src/commands/importModel';
import { sqlScriptTableCount, sqlScriptTableKeys } from '../../src/services/importSources';
import { sqlDdlToDbml } from '../../src/services/sqlImportEngine';

const SCHEMA = 'CREATE TABLE customers (\n  id int PRIMARY KEY,\n  name varchar(100)\n);\n\nCREATE TABLE orders (\n  id int PRIMARY KEY,\n  customer_id int REFERENCES customers (id)\n);\n';
const ORDERS_V2 = 'CREATE TABLE orders (\n  id bigint PRIMARY KEY,\n  customer_id int,\n  placed_at timestamp\n);\n';

/** A folder of `files` (relative path → text) as the start screen's look reads it. */
function io(files: Record<string, string>): DetectImportIo {
  const root = '/demo';
  const dirs = new Map<string, Map<string, boolean>>();
  for (const rel of Object.keys(files)) {
    const parts = rel.split('/');
    for (let i = 0; i < parts.length; i++) {
      const dir = [root, ...parts.slice(0, i)].join('/');
      if (!dirs.has(dir)) dirs.set(dir, new Map());
      dirs.get(dir)!.set(parts[i], i < parts.length - 1);
    }
  }
  return {
    root,
    readDirectory: async (folder) => [...(dirs.get(folder) ?? new Map<string, boolean>())].map(([name, isDir]) => [name, isDir] as const),
    readStart: async (filePath, chars) => (files[filePath.slice(root.length + 1)] ?? '').slice(0, chars),
    size: async (filePath) => (files[filePath.slice(root.length + 1)] ?? '').length,
  };
}

async function counted(files: Record<string, string>): Promise<number | undefined> {
  return (await detectImportFindings(io(files), '.erd-studio', { countTables: true })).sqlTables;
}

describe('follow-up to #418: the start suggestion counts tables, not CREATE TABLE statements', () => {
  it('a script, its backup copy and a v2 of one table: 2 tables, as the import draws (was 5)', async () => {
    const files = { 'sql/schema.sql': SCHEMA, 'sql/backup/schema.sql': SCHEMA, 'sql/v2/orders.sql': ORDERS_V2 };
    expect(await counted(files)).toBe(2);
    const drawn = sqlDdlToDbml({ dialect: 'postgres', files: Object.entries(files).map(([name, text]) => ({ name, text })) });
    expect(drawn.ok && drawn.tableCount).toBe(2);
  });

  it('the importer\'s identity: case aside, and a name without a schema is in the default one', async () => {
    expect(await counted({ 'a.sql': 'CREATE TABLE Orders (id int);\n', 'b.sql': 'create table public.ORDERS (id int);\n' })).toBe(1);
    // Two schemas are two tables.
    expect(await counted({ 'a.sql': 'CREATE TABLE sales.orders (id int);\n', 'b.sql': 'CREATE TABLE archive.orders (id int);\n' })).toBe(2);
    expect(sqlScriptTableKeys('a.sql', 'CREATE TABLE sales.orders (id int);\nCREATE TABLE "Customer" (id int);\n')).toEqual(['sales.orders', 'public.customer']);
  });

  it('within one file too, and still only tables with a column list', async () => {
    expect(await counted({ 'a.sql': 'CREATE TABLE t (id int);\nCREATE TABLE IF NOT EXISTS t (id int);\nCREATE TABLE u AS SELECT 1 AS id;\n' })).toBe(1);
    // The per-file statement count the quick path reads is unchanged.
    expect(sqlScriptTableCount('a.sql', 'CREATE TABLE t (id int);\nCREATE TABLE t (id int);\n')).toBe(2);
  });

  it('a file the look does not offer gives no tables', () => {
    expect(sqlScriptTableKeys('macros/x.sql', 'CREATE TABLE t (id int);\n')).toEqual([]);
  });
});
