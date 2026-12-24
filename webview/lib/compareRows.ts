/**
 * Compare's rows: the differences of a report, as the panel lists them, in
 * three sections: what only dbt has, what the two sides declare differently,
 * and what only the design has. Compare is always made from the design (the
 * logical stage), so the report's source is the design and its target is dbt.
 *
 * Rows never move under the pointer: `mergeCompareRows` keeps a settled row
 * in its place, saying what became of it ("Added"), for as long as the
 * comparison is open. What became of it is read off the design itself, so an
 * Undo, or an Add made on the canvas, needs no bookkeeping here.
 *
 * Pure: the comparison itself is the host's (`computeSubjectAreaDiff`).
 */

import type { DiscrepancyReport, RelationshipDiscrepancy } from '../../src/types/discrepancy';
import type { DisplaySubjectArea } from '../../src/types/display';
import { sameName } from '../../src/types/naming';
import { columnKey, relationshipSelectionKey, tableKey } from '../../src/types/syncPlan';

export type CompareSection = 'fromDbt' | 'different' | 'fromDesign';
export type SettledNote = 'Added' | 'Used' | 'Removed';

export interface CompareRow {
  /** The difference's selection key (`src/types/syncPlan.ts`). */
  key: string;
  section: CompareSection;
  kind: 'table' | 'column' | 'type' | 'relationship';
  /** The table the row is listed under. */
  table: string;
  name: string;
  /** The dim text beside the name. */
  detail: string;
  /** Every key this row stands for: its own, and a new table's columns. */
  keys: string[];
  /** Rows of the same section this one cannot do without (a relationship's columns). */
  needs: string[];
  /** On a `different` row: what each side has. */
  sides?: { design: string; dbt: string };
  /** A dbt request leaves it out until the user ticks it. */
  unticked?: true;
  /** What the design can drop for it: this row's difference, or the whole table. */
  removable?: 'difference' | 'table';
  /** The relationship behind a `relationship` row, and the column behind the others. */
  link?: Pick<RelationshipDiscrepancy, 'fromModel' | 'fromColumn' | 'toModel' | 'toColumn'>;
  column?: string;
  /** Set once the difference has gone: what became of it. */
  settled?: SettledNote;
}

const cardinalityWords = (c: string | undefined): string => (c ?? '').replace(/-/g, ' ');

/** The design's tables whose file does not read, so nothing about them can be compared. */
export const unreadableTables = (design: DisplaySubjectArea | null): string[] =>
  (design?.models ?? []).filter((m) => m.loadError).map((m) => m.name);

/** The report's differences, in the panel's order. Those of an `unreadable` table only reflect the failed read. */
export function compareRowsOf(report: DiscrepancyReport, unreadable: readonly string[] = []): CompareRow[] {
  const rows: CompareRow[] = [];
  const unread = new Set(unreadable.map((name) => name.toLowerCase()));
  const notInDbt = new Set<string>();
  const notInDesign = new Set<string>();
  for (const model of report.models) {
    const table = model.name;
    if (unread.has(table.toLowerCase())) continue;
    if (model.status !== 'matched') {
      const inDesign = model.status === 'extra';
      (inDesign ? notInDbt : notInDesign).add(table.toLowerCase());
      rows.push({
        key: tableKey(table),
        section: inDesign ? 'fromDesign' : 'fromDbt',
        kind: 'table',
        table,
        name: 'The whole table',
        detail: inDesign ? 'no dbt model yet' : 'only in dbt',
        keys: [tableKey(table), ...(inDesign ? model.columns.map((c) => columnKey(table, c.name)) : [])],
        needs: [],
        ...(inDesign ? { removable: 'table' as const } : {}),
      });
      continue;
    }
    for (const c of model.columns) {
      if (c.status === 'matched') continue;
      const key = columnKey(table, c.name);
      const base = { key, table, name: c.name, column: c.name, keys: [key], needs: [] };
      if (c.status === 'type-mismatch') {
        rows.push({
          ...base, section: 'different', kind: 'type', detail: '',
          sides: { design: c.sourceDataType ?? '', dbt: c.targetDataType ?? '' },
        });
      } else if (c.status === 'undeclared') {
        // Only one side says a type: it is that side's to give.
        rows.push(c.sourceDataType
          ? { ...base, section: 'fromDesign', kind: 'type', detail: `type ${c.sourceDataType}` }
          : { ...base, section: 'fromDbt', kind: 'type', detail: `type ${c.targetDataType ?? ''}` });
      } else if (c.status === 'missing') {
        rows.push({ ...base, section: 'fromDbt', kind: 'column', detail: c.targetDataType ?? '' });
      } else {
        rows.push({ ...base, section: 'fromDesign', kind: 'column', detail: c.sourceDataType ?? '', removable: 'difference' });
      }
    }
  }

  const held = new Map(rows.map((r) => [`${r.section} ${r.key.toLowerCase()}`, r.key]));
  for (const r of report.relationships) {
    if (r.status === 'matched' || unread.has(r.fromModel.toLowerCase()) || unread.has(r.toModel.toLowerCase())) continue;
    const pairs = r.pairs && r.pairs.length > 1 ? r.pairs : [{ fromColumn: r.fromColumn, toColumn: r.toColumn }];
    const from = pairs.length > 1 ? `(${pairs.map((p) => p.fromColumn).join(', ')})` : r.fromColumn;
    const key = relationshipSelectionKey(r);
    const section: CompareSection = r.status === 'cardinality-mismatch' ? 'different' : r.status === 'missing' ? 'fromDbt' : 'fromDesign';
    // What the relationship stands on, where that side lacks it too.
    const whole = section === 'fromDbt' ? notInDesign : notInDbt;
    const needs = [r.fromModel, r.toModel].flatMap((table, end) => (whole.has(table.toLowerCase())
      ? [tableKey(table)]
      : pairs.map((p) => columnKey(table, end === 0 ? p.fromColumn : p.toColumn))))
      .map((need) => held.get(`${section} ${need.toLowerCase()}`))
      .filter((need): need is string => need !== undefined);
    rows.push({
      key,
      section,
      kind: 'relationship',
      table: r.fromModel,
      name: `${from} → ${sameName(r.fromModel, r.toModel) ? 'itself' : r.toModel}`,
      detail: section === 'different' ? '' : 'relationship',
      keys: [key],
      needs: [...new Set(needs)],
      link: { fromModel: r.fromModel, fromColumn: r.fromColumn, toModel: r.toModel, toColumn: r.toColumn },
      ...(section === 'different' ? { sides: { design: cardinalityWords(r.sourceCardinality), dbt: cardinalityWords(r.targetCardinality) } } : {}),
      // A composite dbt has no plain test for: only if the user wants it.
      ...(section === 'fromDesign' ? (r.composite ? { unticked: true as const } : { removable: 'difference' as const }) : {}),
    });
  }
  return rows;
}

/** What became of a row whose difference has gone, or null when dbt settled it (the row then clears). */
function settledBy(row: CompareRow, design: DisplaySubjectArea | null): SettledNote | null {
  const table = design?.models.find((m) => sameName(m.name, row.table));
  const column = row.column === undefined ? undefined : table?.columns.find((c) => sameName(c.name, row.column!));
  const link = row.link;
  const inDesign = link
    ? design?.relationships.find((r) => sameName(r.fromModel, link.fromModel) && sameName(r.fromColumn, link.fromColumn)
      && sameName(r.toModel, link.toModel) && sameName(r.toColumn, link.toColumn))
    : row.kind === 'table' ? table : column;
  if (row.section === 'fromDesign') return inDesign ? null : 'Removed';
  if (!inDesign) return null;
  if (row.section === 'fromDbt') return 'Added';
  const now = link ? cardinalityWords((inDesign as { cardinality?: string }).cardinality) : column?.dataType ?? '';
  return now.trim().toLowerCase() === row.sides?.dbt.trim().toLowerCase() ? 'Used' : null;
}

/**
 * The rows after the comparison was worked out again: the ones on screen stay
 * where they are, a settled one says what became of it or clears, and a new
 * difference joins the end of its table's.
 */
export function mergeCompareRows(shown: readonly CompareRow[], report: DiscrepancyReport, design: DisplaySubjectArea | null): CompareRow[] {
  const next = compareRowsOf(report, unreadableTables(design));
  const id = (r: CompareRow): string => `${r.section} ${r.key}`;
  const byId = new Map(next.map((r) => [id(r), r]));
  const kept: CompareRow[] = [];
  for (const row of shown) {
    const still = byId.get(id(row));
    if (still) {
      kept.push(still);
      byId.delete(id(row));
      continue;
    }
    // The same difference, now in another section: only the new row speaks for it.
    if (next.some((r) => r.key === row.key)) continue;
    const settled = settledBy(row, design);
    if (settled) kept.push({ ...row, settled });
  }
  return [...kept, ...byId.values()];
}

/** Rows grouped under their tables, in the order each table first appears. */
export function rowsByTable(rows: readonly CompareRow[]): Array<{ table: string; rows: CompareRow[] }> {
  const groups = new Map<string, CompareRow[]>();
  for (const row of rows) {
    const group = groups.get(row.table);
    if (group) group.push(row); else groups.set(row.table, [row]);
  }
  return [...groups].map(([table, held]) => ({ table, rows: held }));
}

/** What the user decided about the rows that go to dbt. */
export interface CompareChoices {
  /** `fromDesign` rows whose tick differs from where it starts. */
  flipped: ReadonlySet<string>;
  /** `different` rows where dbt should change ("Keep"). */
  kept: ReadonlySet<string>;
  /** `fromDbt` rows dbt should drop instead. */
  dropped: ReadonlySet<string>;
}

export const NO_CHOICES: CompareChoices = { flipped: new Set(), kept: new Set(), dropped: new Set() };

export const isTicked = (row: CompareRow, flipped: ReadonlySet<string>): boolean => flipped.has(row.key) === (row.unticked === true);

/** The rows dbt is asked to change, as `choices` stand. */
export function rowsForDbt(rows: readonly CompareRow[], choices: CompareChoices): CompareRow[] {
  return rows.filter((r) => !r.settled && (r.section === 'fromDesign' ? isTicked(r, choices.flipped)
    : r.section === 'different' ? choices.kept.has(r.key)
      : choices.dropped.has(r.key)));
}

/**
 * Tick or untick `rows`. A relationship dbt is asked to test needs its
 * columns there, so ticking one ticks them, and unticking a column unticks
 * the relationships on it.
 */
export function tickRows(all: readonly CompareRow[], rows: readonly CompareRow[], ticked: boolean, flipped: ReadonlySet<string>): Set<string> {
  const next = new Set(flipped);
  const set = (row: CompareRow): void => {
    if ((row.unticked === true) === ticked) next.add(row.key); else next.delete(row.key);
  };
  const keys = new Set(rows.map((r) => r.key));
  for (const row of rows) set(row);
  for (const other of all) {
    if (other.section !== 'fromDesign' || other.settled || keys.has(other.key)) continue;
    const linked = ticked ? rows.some((r) => r.needs.includes(other.key)) : other.needs.some((need) => keys.has(need));
    if (linked) set(other);
  }
  return next;
}

/** The keys Add sends for `rows`: theirs, and those of the rows they need. */
export function keysToAdd(all: readonly CompareRow[], rows: readonly CompareRow[]): string[] {
  const byKey = new Map(all.filter((r) => r.section === 'fromDbt' && !r.settled).map((r) => [r.key, r]));
  return [...new Set(rows.flatMap((r) => [...r.keys, ...r.needs.flatMap((need) => byKey.get(need)?.keys ?? [])]))];
}
