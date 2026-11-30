// @vitest-environment jsdom
/**
 * #384: a table's sample rows (its DBML file's records block) can be checked
 * from its canvas card, not only from the Detail panel.
 *
 * - `transformSubjectArea` puts a row count on a logical table's node, never
 *   the rows: no cell value rides on node data.
 * - The header draws a sample-rows icon for that count, named by the count
 *   alone; hovering it (after the usual delay) or focusing it from the
 *   keyboard shows the first rows, read from the store.
 * - No icon for a table without rows, on the physical stage, or in the viewer.
 * - A press anywhere, a wheel or Escape closes the card (a node drag or a zoom
 *   would otherwise leave it behind), and rows that disappear take it with them.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, fireEvent, cleanup } from '@testing-library/react';
import type React from 'react';
import type { DisplayColumn, DisplaySubjectArea, DisplayTable, SampleCell, SampleData } from '@erd-studio/core';

vi.mock('@xyflow/react', () => ({
  Handle: () => null,
  Position: { Top: 'top', Right: 'right', Bottom: 'bottom', Left: 'left' },
}));

import { TableNode } from '../../src/components/Graph/ModelNode';
import { PEEK_LINES_SHOWN, PEEK_ROWS_SHOWN, peekCutNote, sampleRowsLabel } from '../../src/components/Graph/SampleRowsPeek';
import { transformSubjectArea } from '../../src/lib/graphTransformer';
import { estimateNodeWidth } from '../../src/lib/nodeSizing';
import { CanvasStoreProvider, createCanvasStore } from '../../src/store/editorStore';
import { CanvasEnvironmentProvider } from '../../src/host/canvasEnvironment';
import type { TableFlowNode } from '../../src/types/graph';

const str = (text: string): SampleCell => ({ text, kind: 'string' });
const num = (text: string): SampleCell => ({ text, kind: 'number' });
/** A value that must never leave the page: not on node data, not in an attribute. */
const SENTINEL = 'Acme Sentinel Pty Ltd';
const SAMPLE: SampleData = {
  columns: ['customer_id', 'customer_name'],
  rows: [[num('1'), str(SENTINEL)], [num('2'), str('Globex')]],
  totalRows: 2,
};
const column = (name: string, isPrimaryKey = false): DisplayColumn =>
  ({ name, dataType: 'varchar', description: '', isPrimaryKey, isForeignKey: false, isNaturalKey: false });
const table = (extra: Partial<DisplayTable> = {}): DisplayTable =>
  ({ name: 'dim_customer', schema: 'silver', description: '', columns: [column('customer_id', true), column('customer_name')], ...extra });
const subjectArea = (models: DisplayTable[], stage: 'logical' | 'physical' = 'logical'): DisplaySubjectArea =>
  ({ schemaVersion: 5, domain: 'crm', layer: 'silver', stage, description: '', models, relationships: [], viewConfig: {}, readOnly: stage === 'physical', positionDraggable: true }) as DisplaySubjectArea;

const nodeOf = (area: DisplaySubjectArea): TableFlowNode =>
  transformSubjectArea(area).nodes.find((n) => n.type === 'model') as TableFlowNode;

function renderNode(area: DisplaySubjectArea, options: { viewer?: boolean } = {}) {
  const store = createCanvasStore({ domain: area });
  const Node = TableNode as unknown as React.ComponentType<{ id: string; data: TableFlowNode['data']; selected: boolean }>;
  const tree = (a: DisplaySubjectArea) => (
    <CanvasStoreProvider store={store}>
      <CanvasEnvironmentProvider viewer={options.viewer ?? false}>
        <Node id="dim_customer" data={nodeOf(a).data} selected={false} />
      </CanvasEnvironmentProvider>
    </CanvasStoreProvider>
  );
  const utils = render(tree(area));
  return { ...utils, store, rerenderWith: (a: DisplaySubjectArea) => { act(() => { store.setState({ domain: a }); }); utils.rerender(tree(a)); } };
}

const card = () => document.body.querySelector('.sample-rows-peek');
const hover = (el: Element) => { fireEvent.mouseEnter(el); act(() => { vi.advanceTimersByTime(500); }); };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('#384 the node carries a row count, never the rows', () => {
  it('a logical table with rows gets sampleRowCount, counting totalRows past the read limit', () => {
    expect(nodeOf(subjectArea([table({ sampleData: SAMPLE })])).data.sampleRowCount).toBe(2);
    const capped = { ...SAMPLE, totalRows: 250 };
    expect(nodeOf(subjectArea([table({ sampleData: capped })])).data.sampleRowCount).toBe(250);
  });

  it('no cell value appears anywhere on the node data', () => {
    const nodes = transformSubjectArea(subjectArea([table({ sampleData: SAMPLE })])).nodes;
    expect(JSON.stringify(nodes)).not.toContain(SENTINEL);
  });

  it('no count without rows, with an empty list, or on the physical stage', () => {
    expect('sampleRowCount' in nodeOf(subjectArea([table()])).data).toBe(false);
    expect('sampleRowCount' in nodeOf(subjectArea([table({ sampleData: { columns: ['customer_id'], rows: [], totalRows: 0 } })])).data).toBe(false);
    expect('sampleRowCount' in nodeOf(subjectArea([table({ sampleData: SAMPLE })], 'physical')).data).toBe(false);
  });

  it('the width estimate reserves the icon only when there are rows', () => {
    const without = nodeOf(subjectArea([table()])).data;
    const withRows = nodeOf(subjectArea([table({ sampleData: SAMPLE })])).data;
    // A header long enough to be the widest line, so the icon is what decides.
    const long = 'a_rather_long_table_name_that_sets_the_width';
    expect(estimateNodeWidth({ ...withRows, modelName: long })).toBeGreaterThan(estimateNodeWidth({ ...without, modelName: long }));
    expect(estimateNodeWidth(without)).toBe(estimateNodeWidth({ ...without, sampleRowCount: undefined }));
  });
});

describe('#384 the header icon and its card', () => {
  it('a logical table with rows draws an icon in its header, named by the count alone', () => {
    const { container, getByRole } = renderNode(subjectArea([table({ sampleData: SAMPLE })]));
    const icon = getByRole('button', { name: sampleRowsLabel(2) });
    expect(container.querySelector('.model-node__header')?.contains(icon)).toBe(true);
    expect(icon.getAttribute('aria-label')).toBe('Sample data: 2 rows');
    // Nothing of the rows is in the page until the card opens.
    expect(document.body.textContent).not.toContain(SENTINEL);
  });

  it('hovering it shows the rows after the delay; leaving hides them', () => {
    const { getByRole } = renderNode(subjectArea([table({ sampleData: SAMPLE })]));
    const icon = getByRole('button', { name: /sample data/i });
    fireEvent.mouseEnter(icon);
    act(() => { vi.advanceTimersByTime(200); });
    expect(card()).toBeNull();
    act(() => { vi.advanceTimersByTime(300); });
    expect(card()?.textContent).toContain(SENTINEL);
    expect(card()?.textContent).toContain('Globex');
    expect(card()?.textContent).toContain('customer_name');
    // The card is outside the node, so the node's overflow never clips it.
    expect(document.querySelector('.model-node')?.contains(card())).toBe(false);
    fireEvent.mouseLeave(icon);
    expect(card()).toBeNull();
  });

  it('keyboard focus opens it at once; a focus from a press does not', () => {
    const { getByRole } = renderNode(subjectArea([table({ sampleData: SAMPLE })]));
    const icon = getByRole('button', { name: /sample data/i });
    act(() => { icon.focus(); });
    expect(card()?.textContent).toContain(SENTINEL);
    act(() => { icon.blur(); });
    expect(card()).toBeNull();
    fireEvent.pointerDown(icon);
    act(() => { icon.focus(); });
    expect(card()).toBeNull();
  });

  it('a press anywhere (a node drag), a wheel (zoom) or Escape closes it', () => {
    const { getByRole } = renderNode(subjectArea([table({ sampleData: SAMPLE })]));
    const icon = getByRole('button', { name: /sample data/i });
    for (const close of [
      () => fireEvent.pointerDown(document.querySelector('.model-node__header')!),
      () => fireEvent.wheel(window),
      () => fireEvent.keyDown(window, { key: 'Escape' }),
    ]) {
      hover(icon);
      expect(card()).not.toBeNull();
      close();
      expect(card()).toBeNull();
      fireEvent.mouseLeave(icon);
    }
  });

  it('the Escape that closes the card goes no further; the next one reaches the canvas', () => {
    const { getByRole } = renderNode(subjectArea([table({ sampleData: SAMPLE })]));
    const canvasEscape = vi.fn();
    window.addEventListener('keydown', canvasEscape);
    try {
      hover(getByRole('button', { name: /sample data/i }));
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(card()).toBeNull();
      expect(canvasEscape).not.toHaveBeenCalled();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(canvasEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('keydown', canvasEscape);
    }
  });

  it('never opens while a button is held (a relationship drag passing over the icon)', () => {
    const { getByRole } = renderNode(subjectArea([table({ sampleData: SAMPLE })]));
    fireEvent.mouseEnter(getByRole('button', { name: /sample data/i }), { buttons: 1 });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(card()).toBeNull();
  });

  it('a focus that is not the keyboard\'s (a window switch giving focus back) does not open it', () => {
    const { getByRole } = renderNode(subjectArea([table({ sampleData: SAMPLE })]));
    const icon = getByRole('button', { name: /sample data/i });
    const matches = vi.spyOn(icon, 'matches').mockImplementation((sel: string) => sel !== ':focus-visible');
    act(() => { icon.focus(); });
    expect(card()).toBeNull();
    matches.mockRestore();
  });

  it('the rows it shows fit its width (SampleRowsPeek.css against PEEK_ROWS_SHOWN)', () => {
    const css = readFileSync(join(__dirname, '../../src/components/Graph/SampleRowsPeek.css'), 'utf-8');
    const px = (re: RegExp) => Number(re.exec(css)?.[1]);
    const cardMax = px(/\.sample-rows-peek \{[^}]*max-width: min\((\d+)px/);
    const cellMax = px(/\.sample-rows-peek \.sample-data__cell \{\s*max-width: (\d+)px/);
    const nameMax = px(/\.sample-rows-peek \.sample-data__corner \{\s*max-width: (\d+)px/);
    // Each cell has 8px of padding a side (SampleDataSection.css); the card 12px a side, and two 1px borders twice.
    const table = nameMax + 16 + 1 + PEEK_ROWS_SHOWN * (cellMax + 16);
    expect(table + 24 + 4).toBeLessThanOrEqual(cardMax);
  });

  it('rows that disappear take an open card with them, and it does not come back on its own', () => {
    const { getByRole, queryByRole, rerenderWith } = renderNode(subjectArea([table({ sampleData: SAMPLE })]));
    hover(getByRole('button', { name: /sample data/i }));
    expect(card()).not.toBeNull();
    rerenderWith(subjectArea([table()]));
    expect(card()).toBeNull();
    expect(queryByRole('button', { name: /sample data/i })).toBeNull();
    rerenderWith(subjectArea([table({ sampleData: SAMPLE })]));
    expect(card()).toBeNull();
  });

  it('shows the first rows and column lines only, and says what it left out', () => {
    const columns = Array.from({ length: 20 }, (_, i) => `col_${i}`);
    const rows = Array.from({ length: 8 }, (_, r) => columns.map((_, c) => str(`r${r}c${c}`)));
    const data: SampleData = { columns, rows, totalRows: 40 };
    const { getByRole } = renderNode(subjectArea([{ ...table(), columns: columns.map((c) => column(c)), sampleData: data }]));
    hover(getByRole('button', { name: /sample data/i }));
    const lines = card()!.querySelectorAll('.sample-data__line');
    expect(lines).toHaveLength(PEEK_LINES_SHOWN);
    expect(lines[0].querySelectorAll('td')).toHaveLength(PEEK_ROWS_SHOWN);
    expect(card()!.textContent).not.toContain(`r${PEEK_ROWS_SHOWN}c0`);
    expect(card()!.textContent).toContain(peekCutNote(PEEK_ROWS_SHOWN, 40, PEEK_LINES_SHOWN, 20)!);
    expect(peekCutNote(2, 2, 2, 2)).toBeNull();
  });

  it('no icon without rows, on the physical stage, or in the viewer', () => {
    expect(renderNode(subjectArea([table()])).queryByRole('button', { name: /sample data/i })).toBeNull();
    cleanup();
    expect(renderNode(subjectArea([table({ sampleData: SAMPLE })], 'physical')).queryByRole('button', { name: /sample data/i })).toBeNull();
    cleanup();
    expect(renderNode(subjectArea([table({ sampleData: SAMPLE })]), { viewer: true }).queryByRole('button', { name: /sample data/i })).toBeNull();
  });
});
