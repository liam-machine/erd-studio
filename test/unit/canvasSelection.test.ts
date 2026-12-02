/**
 * What is selected on the canvas (`webview/lib/canvasSelection.ts`), shared
 * by the dbt command menu, the Delete key and the right-click menu (#389).
 */
import { describe, it, expect } from 'vitest';
import type { TableFlowNode, AnnotationFlowNode } from '@erd-studio/renderer/editor';

import {
  contextMenuSelection,
  removableSelectedTables,
  selectedTableNames,
  selectionContextMenuTarget,
} from '../../webview/lib/canvasSelection';

const table = (name: string, selected: boolean, isGhost = false): TableFlowNode => ({
  id: name, type: 'model', selected, position: { x: 0, y: 0 },
  data: { modelName: name, stage: 'logical', layer: 'gold', columns: [], isStub: false, ...(isGhost ? { isGhost: true } : {}) },
} as TableFlowNode);
const note = (id: string): AnnotationFlowNode => ({
  id: `annotation-${id}`, type: 'annotation', selected: true, position: { x: 0, y: 0 },
  data: { annotationId: id, text: '' },
} as unknown as AnnotationFlowNode);

const NODES = [table('a', true), table('b', false), table('c', true), table('ghost', true, true), note('n1')];

describe('canvas selection', () => {
  it('selectedTableNames: every selected table node, in canvas order, no notes', () => {
    expect(selectedTableNames(NODES)).toEqual(['a', 'c', 'ghost']);
  });

  it('removableSelectedTables: only tables on this diagram, never a comparison ghost', () => {
    expect(removableSelectedTables(NODES, ['a', 'b', 'c'])).toEqual(['a', 'c']);
    // A stale node whose table has left the diagram is not removable either.
    expect(removableSelectedTables(NODES, ['a'])).toEqual(['a']);
  });

  it('contextMenuSelection: the whole selection only when the right-clicked table is one of two or more', () => {
    expect(contextMenuSelection(['a', 'c'], 'c')).toEqual(['a', 'c']);
    expect(contextMenuSelection(['a', 'c'], 'b')).toEqual([]);
    expect(contextMenuSelection(['a'], 'a')).toEqual([]);
  });

  it('selectionContextMenuTarget: the table under the cursor, else the first selected', () => {
    expect(selectionContextMenuTarget(['a', 'c'], 'c')).toBe('c');
    // An unselected table inside the box gets its own menu, as anywhere else.
    expect(selectionContextMenuTarget(['a', 'c'], 'b')).toBe('b');
    expect(selectionContextMenuTarget(['a', 'c'], null)).toBe('a');
    expect(selectionContextMenuTarget([], null)).toBeNull();
  });
});
