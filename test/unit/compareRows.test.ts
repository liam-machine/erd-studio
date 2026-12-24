/** Compare's rows (`webview/lib/compareRows.ts`): the sections, what stays on screen, and what is ticked. */
import { describe, expect, it } from 'vitest';

import { compareRowsOf, isTicked, keysToAdd, mergeCompareRows, rowsForDbt, tickRows, NO_CHOICES, type CompareRow } from '../../webview/lib/compareRows';
import type { DiscrepancyReport, RelationshipDiscrepancy } from '../../src/types/discrepancy';
import type { DisplaySubjectArea } from '../../src/types/display';

const report = (models: unknown[], relationships: Partial<RelationshipDiscrepancy>[] = []): DiscrepancyReport =>
  ({ sourceStage: 'logical', targetStage: 'physical', models, relationships }) as unknown as DiscrepancyReport;
const matched = (name: string, ...columns: unknown[]) => ({ name, status: 'matched', columns });
const design = (tables: Record<string, Record<string, string>>, relationships: unknown[] = []): DisplaySubjectArea => ({
  stage: 'logical', relationships,
  models: Object.entries(tables).map(([name, columns]) => ({ name, columns: Object.entries(columns).map(([c, dataType]) => ({ name: c, dataType })) })),
}) as unknown as DisplaySubjectArea;
const shape = (rows: CompareRow[]) => rows.map((r) => `${r.section} ${r.table}.${r.name}${r.detail ? ` [${r.detail}]` : ''}`);

const link = { fromModel: 'orders', fromColumn: 'customer_id', toModel: 'customers', toColumn: 'customer_id' };

describe('compareRowsOf', () => {
  it('puts each difference in the section that settles it', () => {
    expect(shape(compareRowsOf(report([
      matched('orders',
        { name: 'id', status: 'matched' },
        { name: 'email', status: 'missing', targetDataType: 'varchar' },
        { name: 'total', status: 'type-mismatch', sourceDataType: 'float', targetDataType: 'numeric' },
        { name: 'channel', status: 'extra', sourceDataType: 'varchar' },
        { name: 'note', status: 'undeclared', sourceDataType: 'text' },
        { name: 'seen_at', status: 'undeclared', targetDataType: 'timestamp' }),
      { name: 'returns', status: 'extra', columns: [{ name: 'return_id', status: 'extra' }] },
    ], [{ ...link, status: 'missing' }, { ...link, toModel: 'orders', status: 'cardinality-mismatch', sourceCardinality: 'one-to-one', targetCardinality: 'many-to-one' }])))).toEqual([
      'fromDbt orders.email [varchar]',
      'different orders.total',
      'fromDesign orders.channel [varchar]',
      'fromDesign orders.note [type text]',
      'fromDbt orders.seen_at [type timestamp]',
      'fromDesign returns.The whole table [no dbt model yet]',
      'fromDbt orders.customer_id → customers [relationship]',
      'different orders.customer_id → itself',
    ]);
  });

  it('leaves out a table whose file does not read, and its relationships', () => {
    expect(compareRowsOf(report([matched('Orders', { name: 'a', status: 'missing' })], [{ ...link, status: 'missing' }]), ['orders'])).toEqual([]);
  });

  it('a relationship names the rows it stands on; a composite starts unticked and is not removed here', () => {
    const rows = compareRowsOf(report(
      [matched('orders', { name: 'customer_id', status: 'missing' }), matched('lines', { name: 'a', status: 'extra' })],
      [{ ...link, status: 'missing' }, {
        fromModel: 'lines', fromColumn: 'a', toModel: 'orders', toColumn: 'a', status: 'extra', composite: true,
        pairs: [{ fromColumn: 'a', toColumn: 'a' }, { fromColumn: 'b', toColumn: 'b' }],
      } as Partial<RelationshipDiscrepancy>],
    ));
    const [single, composite] = rows.filter((r) => r.kind === 'relationship');
    expect(single.needs).toEqual(['col:orders:customer_id']);
    expect(keysToAdd(rows, [single])).toEqual([single.key, 'col:orders:customer_id']);
    expect(composite).toMatchObject({ name: '(a, b) → orders', unticked: true });
    expect(composite.removable).toBeUndefined();
  });
});

describe('mergeCompareRows', () => {
  const before = report([matched('orders',
    { name: 'email', status: 'missing', targetDataType: 'varchar' },
    { name: 'total', status: 'type-mismatch', sourceDataType: 'float', targetDataType: 'NUMERIC' },
    { name: 'channel', status: 'extra', sourceDataType: 'varchar' },
    { name: 'old', status: 'extra', sourceDataType: 'varchar' })]);
  const start = design({ orders: { total: 'float', channel: 'varchar', old: 'varchar' } });
  const settled = (rows: CompareRow[]) => Object.fromEntries(rows.map((r) => [r.name, r.settled ?? null]));

  it('keeps settled rows in place with what became of them, clears what dbt settled, and takes Undo as it comes', () => {
    const shown = mergeCompareRows([], before, start);
    // email added, total taken from dbt, old removed; channel now in dbt too.
    const after = mergeCompareRows(shown, report([matched('orders')]), design({ orders: { total: 'numeric', channel: 'varchar', email: 'varchar' } }));
    expect(settled(after)).toEqual({ email: 'Added', total: 'Used', old: 'Removed' });
    expect(after.map((r) => r.name)).toEqual(['email', 'total', 'old']);

    expect(settled(mergeCompareRows(after, before, start))).toEqual({ email: null, total: null, old: null, channel: null });
  });

  it('a difference that turned into another is listed once, as what it is now', () => {
    const shown = mergeCompareRows([], before, start);
    const next = mergeCompareRows(shown, report([matched('orders', { name: 'email', status: 'type-mismatch', sourceDataType: 'int', targetDataType: 'varchar' })]),
      design({ orders: { email: 'int' } }));
    expect(next.filter((r) => r.name === 'email').map((r) => r.section)).toEqual(['different']);
  });
});

describe('what goes to dbt', () => {
  const rows = compareRowsOf(report(
    [matched('orders', { name: 'customer_id', status: 'extra' }, { name: 'total', status: 'type-mismatch', sourceDataType: 'a', targetDataType: 'b' }, { name: 'email', status: 'missing' })],
    [{ ...link, status: 'extra' }],
  ));
  const [column, , , relationship] = rows;

  it('everything only the design has, and nothing else, until the user says', () => {
    expect(rowsForDbt(rows, NO_CHOICES)).toEqual([column, relationship]);
    expect(rowsForDbt(rows, { flipped: new Set([column.key, relationship.key]), kept: new Set(['col:orders:total']), dropped: new Set(['col:orders:email']) }).map((r) => r.name))
      .toEqual(['total', 'email']);
  });

  it('a column unticked takes its relationship with it, and the relationship ticked brings its column back', () => {
    const off = tickRows(rows, [column], false, new Set());
    expect([column, relationship].map((r) => isTicked(r, off))).toEqual([false, false]);
    const on = tickRows(rows, [relationship], true, off);
    expect([column, relationship].map((r) => isTicked(r, on))).toEqual([true, true]);
  });
});
