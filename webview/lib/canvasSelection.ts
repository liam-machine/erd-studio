/**
 * What is selected on the canvas, read from React Flow's own selection (the
 * `selected` flag on each node — the source of truth for a multi-select; the
 * store's `selectedNode` holds one table only).
 *
 * The dbt command menu, the Delete key and the right-click menu all ask here,
 * so they never disagree about which tables are selected.
 */

import type { TableFlowNode, AnnotationFlowNode } from '@erd-studio/renderer/editor';

type CanvasNode = TableFlowNode | AnnotationFlowNode;

/** The canvas names of the tables selected on the canvas, in canvas order. */
export function selectedTableNames(nodes: ReadonlyArray<CanvasNode>): string[] {
  return nodes
    .filter((n): n is TableFlowNode => n.type === 'model' && n.selected === true)
    .map((n) => n.data.modelName);
}

/**
 * The selected tables that Remove from Diagram can remove: tables this
 * diagram holds (`onDiagram`, the domain's model names). A comparison ghost
 * (a table only the other stage has) is a selectable node too, but it is not
 * on the diagram, and naming it would have the host offer to delete a table
 * file the user never put here.
 */
export function removableSelectedTables(nodes: ReadonlyArray<CanvasNode>, onDiagram: ReadonlyArray<string>): string[] {
  const members = new Set(onDiagram);
  return nodes
    .filter((n): n is TableFlowNode => n.type === 'model' && n.selected === true && !n.data.isGhost)
    .map((n) => n.data.modelName)
    .filter((name) => members.has(name));
}

/**
 * The tables a right-click on `clicked` acts on: the whole selection when
 * `clicked` is one of two or more removable selected tables, otherwise none
 * (the menu is that one table's own). Right-clicking a table outside the
 * selection is about that table, as in the Table Library and most editors.
 */
export function contextMenuSelection(selection: ReadonlyArray<string>, clicked: string): string[] {
  return selection.length >= 2 && selection.includes(clicked) ? [...selection] : [];
}

/**
 * Which table a right-click on a box selection opens the menu for. After a
 * Shift+drag, React Flow lays its selection rectangle over the whole box, so
 * the right-click lands on the rectangle, not on a table card (#389). The
 * table under the cursor wins, selected or not (an unselected one gets its
 * own menu, as a right-click on it anywhere else would); on empty space in
 * the box, the first selected table. Null when there is neither.
 */
export function selectionContextMenuTarget(selection: ReadonlyArray<string>, underCursor: string | null): string | null {
  return underCursor ?? selection[0] ?? null;
}
