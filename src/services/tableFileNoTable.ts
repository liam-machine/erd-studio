/**
 * The words for a `.dbml` table file that declares no Table yet (#416): an
 * empty file, or one holding only comments, as a file started by hand (the
 * Explorer's New File, or an assistant that creates the file before it fills
 * it) is. Core marks it with `noTable` on its `structure:notOneTable` error;
 * a file with two or more Tables keeps the "move any other Table" advice.
 *
 * Shared by the warning, the Table Library's tooltip and the CLI's doctor,
 * so it imports no `vscode`.
 */

import { dbmlName } from '@erd-studio/core';

/** The parts of a table file's error that decide whether it is a file with no Table yet. */
export interface NoTableFacts {
  kind: string;
  code?: string;
  noTable?: true;
  mergeConflict?: true;
}

/** Whether a table file's error is a file with no Table in it yet (`noTable` on `structure:notOneTable`). */
export function isNoTableError(error: NoTableFacts): boolean {
  return error.kind === 'dbmlStructure' && error.code === 'structure:notOneTable' && error.noTable === true && !error.mergeConflict;
}

/** A path's file name without its `.dbml` (either separator). */
export function dbmlFileStem(filePath: string): string {
  const base = filePath.replace(/^.*[\\/]/, '');
  return base.toLowerCase().endsWith('.dbml') ? base.slice(0, -'.dbml'.length) : base;
}

/**
 * The Table the file should hold, as DBML names it: `Table sales.fct_order { … }`
 * for `tables/sales/fct_order.dbml` (its schema folder, then its name), and
 * `Table fct_order { … }` when the file sits in no schema folder.
 */
export function noTableDeclaration(stem: string, schema?: string): string {
  const name = schema !== undefined && schema !== '' ? `${dbmlName(schema)}.${dbmlName(stem)}` : dbmlName(stem);
  return `Table ${name} { … }`;
}

/**
 * How to fix it, as the end of a sentence: `write one as Table sales.fct_order { … },
 * named after its schema folder and file name, or delete the file`.
 */
export function noTableAdvice(stem: string, schema?: string): string {
  const named = schema !== undefined && schema !== '' ? 'named after its schema folder and file name' : 'named after the file';
  return `write one as ${noTableDeclaration(stem, schema)}, ${named}, or delete the file`;
}
