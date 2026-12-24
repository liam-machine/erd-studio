/**
 * Compare's changes to the design: what one click of Add, Use or Remove from
 * your design (or an Add all) writes to the table library.
 *
 * The changes come from the sync plan (`buildSyncPlan`), so the canvas never
 * decides a difference by itself; the relationships are planned by
 * `planRelationshipWrites`, the one relationship planner. This module only
 * puts the two together into one set of tables to save, so the click is one
 * edit and one undo step. Pure: no I/O and no `vscode`.
 */

import { linkKey } from '@erd-studio/core';
import type { ColumnDef, Relationship, SemanticTable } from '../types/semantic';
import type { CompareChangeKind } from '../types/messages';
import type { SyncPlan } from '../types/syncPlan';
import {
  libraryRelationshipsOf,
  planRelationshipWrites,
  type RelationshipWriteInput,
  type RelationshipWriteOp,
  type RelationshipWritePlan,
  type RelationshipWriteStep,
} from './libraryRelationships';
import { sameName } from '../types/naming';

/** The changes one click asks for, each table named as the library's relationships name it. */
export interface CompareEdit {
  addColumns: Array<{ table: string; column: ColumnDef }>;
  types: Array<{ table: string; column: string; dataType: string }>;
  removeColumns: Array<{ table: string; column: string }>;
  relationships: RelationshipWriteOp[];
}

/**
 * The design's side of `plan` as one edit. `toLibrary` turns the diagram's
 * name for a table into the library's; `columnFromDbt` gives a column as
 * Import from dbt would draw it (its description too).
 */
export function compareEditOf(
  plan: Pick<SyncPlan, 'columns' | 'relationships' | 'sourceStage'>,
  toLibrary: (table: string) => string,
  columnFromDbt: (table: string, column: string) => ColumnDef | undefined,
): CompareEdit {
  const edit: CompareEdit = { addColumns: [], types: [], removeColumns: [], relationships: [] };
  for (const c of plan.columns) {
    const table = toLibrary(c.modelName);
    if (c.action === 'add-column-to-logical') {
      const seeded = columnFromDbt(c.modelName, c.columnName);
      edit.addColumns.push({
        table,
        column: { ...(seeded ?? { description: '' }), name: c.columnName, dataType: c.resolvedDataType ?? seeded?.dataType ?? '' },
      });
    } else if (c.action === 'update-type-in-logical') {
      // dbt declares no type: there is nothing to write.
      if (c.resolvedDataType) edit.types.push({ table, column: c.columnName, dataType: c.resolvedDataType });
    } else if (c.action === 'remove-column-from-logical') {
      edit.removeColumns.push({ table, column: c.columnName });
    }
  }
  const removed: Relationship[] = [];
  for (const r of plan.relationships) {
    const cardinality = (r.groundTruth === plan.sourceStage ? r.sourceCardinality : r.targetCardinality) ?? 'many-to-one';
    const pairs = r.pairs?.length ? r.pairs : [{ fromColumn: r.fromColumn, toColumn: r.toColumn }];
    const links = pairs.map((p): Relationship => ({ fromModel: toLibrary(r.fromModel), ...p, toModel: toLibrary(r.toModel), cardinality }));
    if (r.action === 'add-relationship-to-logical') {
      edit.relationships.push({ kind: 'add', drawn: links[0], ...(pairs.length > 1 ? { extraPairs: pairs.slice(1) } : {}) });
    } else if (r.action === 'update-cardinality-in-logical') {
      edit.relationships.push({ kind: 'update', ends: links[0], cardinality });
    } else if (r.action === 'remove-relationship-from-logical') {
      removed.push(...links);
    }
  }
  if (removed.length > 0) edit.relationships.push({ kind: 'remove', keys: removed });
  return edit;
}

export interface CompareEditCounts {
  columnsAdded: number;
  typesChanged: number;
  columnsRemoved: number;
  relationshipsAdded: number;
  relationshipsChanged: number;
  relationshipsRemoved: number;
}

export type CompareEditPlan =
  | {
    ok: true;
    /** The library tables to save, each a changed copy. */
    changed: SemanticTable[];
    /** The diagram file's own relationships, or null when they are unchanged. */
    domainRelationships: Relationship[] | null;
    /** What was changed: a change the design already holds is not counted. */
    counts: CompareEditCounts;
    steps: RelationshipWriteStep[];
  }
  | Extract<RelationshipWritePlan, { ok: false }>;

const columnOf = (table: SemanticTable, name: string): ColumnDef | undefined =>
  table.columns?.find((c) => sameName(c.name, name));

/**
 * `edit` applied to `input`'s tables: new columns first, so a relationship
 * that needs one finds it, then the relationships, then the columns that go.
 * A column that goes takes its relationships with it (a composite key as a
 * whole). What the design already holds is skipped; a refused relationship
 * refuses the lot.
 */
export function planCompareEdit(edit: CompareEdit, input: RelationshipWriteInput): CompareEditPlan {
  const counts: CompareEditCounts = {
    columnsAdded: 0, typesChanged: 0, columnsRemoved: 0, relationshipsAdded: 0, relationshipsChanged: 0, relationshipsRemoved: 0,
  };
  let models = [...input.models];
  const changed = new Set<string>();
  const missing = (table: string): CompareEditPlan => ({ ok: false, error: `Table "${table}" not found in the Table Library.`, missingModel: table });
  const tableOf = (name: string): SemanticTable | undefined => models.find((m) => sameName(m.name, name));
  const replace = (table: SemanticTable, columns: ColumnDef[]): void => {
    models = models.map((m) => (m === table ? { ...table, columns } : m));
    changed.add(table.name.toLowerCase());
  };

  for (const { table: name, column } of edit.addColumns) {
    const table = tableOf(name);
    if (!table) return missing(name);
    if (columnOf(table, column.name)) continue;
    replace(table, [...(table.columns ?? []), column]);
    counts.columnsAdded++;
  }
  for (const { table: name, column, dataType } of edit.types) {
    const table = tableOf(name);
    if (!table) return missing(name);
    const held = columnOf(table, column);
    if (!held || held.dataType === dataType) continue;
    replace(table, (table.columns ?? []).map((c) => (c === held ? { ...c, dataType } : c)));
    counts.typesChanged++;
  }

  const stored = (): Relationship[] => [...models.flatMap(libraryRelationshipsOf), ...input.domainRelationships];
  const storedKeys = new Set(stored().map(linkKey));
  // A link a file holds already is not added twice. Its table is still saved, unchanged: the
  // edit then imports the file that holds it, which is what the diagram was missing.
  const ops: RelationshipWriteOp[] = edit.relationships.filter((op) => {
    if (op.kind !== 'add' || !storedKeys.has(linkKey(op.drawn))) return true;
    changed.add(op.drawn.fromModel.toLowerCase());
    return false;
  });
  counts.relationshipsAdded = edit.relationships.filter((op) => op.kind === 'add').length;
  counts.relationshipsChanged = ops.filter((op) => op.kind === 'update').length;

  const going = edit.removeColumns.filter(({ table, column }) => {
    const held = tableOf(table);
    return held !== undefined && columnOf(held, column) !== undefined;
  });
  const touching = stored().filter((r) => going.some(({ table, column }) =>
    (sameName(r.fromModel, table) && sameName(r.fromColumn, column)) || (sameName(r.toModel, table) && sameName(r.toColumn, column))));
  const asked = ops.flatMap((op) => (op.kind === 'remove' ? op.keys : [])).filter((r) => storedKeys.has(linkKey(r)));
  const removals = [...new Map([...asked, ...touching].map((r) => [linkKey(r), r])).values()];
  const planned: RelationshipWriteOp[] = [
    ...ops.filter((op) => op.kind !== 'remove'),
    ...(removals.length > 0 ? [{ kind: 'remove' as const, keys: removals }] : []),
  ];
  counts.relationshipsRemoved = removals.length;

  let domainRelationships: Relationship[] | null = null;
  let steps: RelationshipWriteStep[] = [];
  if (planned.length > 0) {
    const written = planRelationshipWrites(planned, { ...input, models });
    if (!written.plan.ok) return written.plan;
    steps = written.steps;
    domainRelationships = written.plan.domainRelationships;
    for (const table of written.plan.changed) {
      models = models.map((m) => (sameName(m.name, table.name) ? table : m));
      changed.add(table.name.toLowerCase());
    }
  }

  for (const { table: name, column } of going) {
    const table = tableOf(name)!;
    replace(table, (table.columns ?? []).filter((c) => !sameName(c.name, column)));
    counts.columnsRemoved++;
  }
  return { ok: true, changed: models.filter((m) => changed.has(m.name.toLowerCase())), domainRelationships, counts, steps };
}

const counted = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The canvas's note once the click is saved ("Added 3 columns to your design."), or null when nothing changed. */
export function compareEditMessage(kind: CompareChangeKind, counts: CompareEditCounts, edit: CompareEdit): string | null {
  const joined = (parts: string[]): string => parts.join(' and ');
  if (kind === 'remove') {
    const { columnsRemoved: columns, relationshipsRemoved: links } = counts;
    if (columns === 1) {
      const theirs = links === 0 ? '' : links === 1 ? ' and its relationship' : ` and its ${links} relationships`;
      return `Removed ${edit.removeColumns[0].column}${theirs} from your design.`;
    }
    const parts = [...(columns > 0 ? [counted(columns, 'column')] : []), ...(links > 0 ? [counted(links, 'relationship')] : [])];
    return parts.length > 0 ? `Removed ${joined(parts)} from your design.` : null;
  }
  const added = [
    ...(counts.columnsAdded > 0 ? [counted(counts.columnsAdded, 'column')] : []),
    ...(counts.relationshipsAdded > 0 ? [counted(counts.relationshipsAdded, 'relationship')] : []),
  ];
  const changed = [
    ...(counts.typesChanged > 0 ? [counted(counts.typesChanged, 'type')] : []),
    ...(counts.relationshipsChanged > 0 ? [counted(counts.relationshipsChanged, 'relationship')] : []),
  ];
  if (added.length === 0 && counts.typesChanged === 1 && counts.relationshipsChanged === 0 && edit.types.length === 1) {
    return `${edit.types[0].column} is now ${edit.types[0].dataType} in your design.`;
  }
  const sentences = [
    ...(added.length > 0 ? [`Added ${joined(added)} to your design.`] : []),
    ...(changed.length > 0 ? [`Changed ${joined(changed)} in your design.`] : []),
  ];
  return sentences.length > 0 ? sentences.join(' ') : null;
}
