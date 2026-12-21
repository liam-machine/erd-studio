// @vitest-environment jsdom
/**
 * A table's canvas context menu (`webview/components/ContextMenu`): change it,
 * find it, its file, then Remove from Diagram, which acts at once (the host's
 * toast offers Undo). A read-only canvas (the physical stage) keeps only the
 * items that write nothing. Most items post their message with the table's
 * name; the host side is `test/unit/revealTable.test.ts`. Rename…, Edit
 * Columns and New Relationship… open the details panel or the dialog instead,
 * and Add Related Tables (n) (#365) posts the detail panel's
 * `addExistingModel(s)` for the related tables off the diagram.
 *
 * Right-clicking one of two or more selected tables gives the selection's
 * menu (#389): Remove N Tables from Diagram, one `removeModels`.
 *
 * The other menus (relationship, note, empty canvas): `contextMenu.canvas.test.tsx`.
 *
 * And the toolbar search's "Not on this diagram" count (`searchElsewhere`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const mockPostMessage = vi.hoisted(() => vi.fn());
vi.mock('../../webview/hooks/useVsCodeApi', () => ({
  useVsCodeApi: () => ({ postMessage: mockPostMessage, getState: vi.fn(), setState: vi.fn() }),
}));

import { ContextMenu, addRelatedTablesLabel, tableMenu } from '../../webview/components/ContextMenu/ContextMenu';
import { otherProjectMatches, searchElsewhereLabel } from '../../webview/components/Toolbar/searchElsewhere';
import { useEditorStore } from '../../webview/store/editorStore';
import type { DisplaySubjectArea, ExistingTablePreview } from '../../src/types/display';
import type { CanvasContext } from '@erd-studio/core';
import type { TableFlowNode, AnnotationFlowNode } from '@erd-studio/renderer/editor';
import { ADD_TABLES_LIMIT } from '@erd-studio/renderer/editor';
import { ADD_EXISTING_TABLES_LIMIT } from '../../src/types/messages';

const initialStoreState = useEditorStore.getState();

function openMenu(options: { readOnly?: boolean; layer?: string; context?: CanvasContext; onDiagram?: string[] } = {}): void {
  useEditorStore.setState({
    domain: {
      schemaVersion: 5,
      domain: 'sales',
      layer: 'gold',
      stage: options.readOnly ? 'physical' : 'logical',
      models: [
        { name: 'fct_order', columns: [], ...(options.layer ? { layer: options.layer } : {}) },
        ...(options.onDiagram ?? []).map((name) => ({ name, columns: [] })),
      ],
      relationships: [],
      viewConfig: { positions: {} },
      readOnly: options.readOnly ?? false,
    } as unknown as DisplaySubjectArea,
    canvasContext: options.context ?? null,
  });
  useEditorStore.getState().openNodeContextMenu(20, 20, 'fct_order');
}

const items = (): string[] => screen.queryAllByRole('menuitem').map((b) => b.getAttribute('aria-label') ?? '');

const labels = (options: Parameters<typeof tableMenu>[0]): string[][] => tableMenu(options).map((group) => group.map((entry) => entry.label));

beforeEach(() => {
  useEditorStore.setState(initialStoreState, true);
  mockPostMessage.mockClear();
});

afterEach(() => cleanup());

describe('tableMenu', () => {
  it('groups every action for a DBML table on an editable canvas', () => {
    expect(labels({ readOnly: false, dbml: true })).toEqual([
      ['Rename…', 'Edit Columns', 'New Relationship…'],
      ['Show on Other Diagrams…', 'Reveal in Table Library'],
      ['Open Table File', 'Copy Path', 'Move Table…'],
      ['Remove from Diagram'],
    ]);
  });

  it('puts Add Related Tables (n) before Show on Other Diagrams… when the table has related tables off the diagram', () => {
    expect(labels({ readOnly: false, dbml: true, related: 3 })[1]).toEqual([
      'Add Related Tables (3)', 'Show on Other Diagrams…', 'Reveal in Table Library',
    ]);
    expect(labels({ readOnly: false, dbml: true, related: 0 }).flat().join()).not.toContain('Add Related Tables');
    expect(labels({ readOnly: true, dbml: true, related: 3 }).flat().join()).not.toContain('Add Related Tables');
  });

  it('asks for no more tables in one go than the host takes', () => {
    expect(ADD_TABLES_LIMIT).toBe(ADD_EXISTING_TABLES_LIMIT);
  });

  it('says when more related tables than one add takes are waiting', () => {
    expect(addRelatedTablesLabel(1)).toBe('Add Related Tables (1)');
    expect(addRelatedTablesLabel(250)).toBe('Add Related Tables (200 of 250)');
  });

  it('leaves out Move Table… for a YAML table, and every write on a read-only canvas', () => {
    expect(labels({ readOnly: false, dbml: false }).flat()).not.toContain('Move Table…');
    expect(labels({ readOnly: true, dbml: true })).toEqual([
      ['Show on Other Diagrams…', 'Reveal in Table Library'],
      ['Open Table File', 'Copy Path'],
    ]);
  });
});

describe('a table\'s context menu', () => {
  it('posts each action with the table\'s name and closes', () => {
    for (const [label, type] of [
      ['Open Table File', 'openModelFile'],
      ['Show on Other Diagrams…', 'showTableOnOtherDiagrams'],
      ['Move Table…', 'moveTable'],
      ['Copy Path', 'copyTablePath'],
      ['Reveal in Table Library', 'revealTableInLibrary'],
    ] as const) {
      openMenu({ layer: 'gold' });
      render(<ContextMenu />);
      fireEvent.click(screen.getByRole('menuitem', { name: label }));
      expect(mockPostMessage).toHaveBeenLastCalledWith({ type, payload: { modelName: 'fct_order' } });
      expect(useEditorStore.getState().contextMenu).toBeNull();
      cleanup();
    }
  });

  it('Remove from Diagram removes at once', () => {
    openMenu({ layer: 'gold' });
    render(<ContextMenu />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from Diagram' }));
    expect(mockPostMessage).toHaveBeenCalledTimes(1);
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'removeModel', payload: { modelName: 'fct_order' } });
    expect(useEditorStore.getState().contextMenu).toBeNull();
  });

  it('Rename… and Edit Columns open the details panel on the table; New Relationship… opens the dialog from it', () => {
    for (const [label, request] of [['Rename…', 'rename'], ['Edit Columns', 'columns']] as const) {
      openMenu();
      render(<ContextMenu />);
      fireEvent.click(screen.getByRole('menuitem', { name: label }));
      expect(useEditorStore.getState()).toMatchObject({ selectedNode: 'fct_order', detailPanelOpen: true, panelRequest: request, contextMenu: null });
      cleanup();
    }
    openMenu();
    render(<ContextMenu />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'New Relationship…' }));
    expect(useEditorStore.getState().newFkDialogOpen).toBe(true);
    expect(useEditorStore.getState().fkDialogPrefill).toMatchObject({ fromModel: 'fct_order' });
    expect(mockPostMessage).not.toHaveBeenCalled();
  });

  it('the arrow keys walk the items and Escape closes the menu, leaving the selection', () => {
    openMenu();
    useEditorStore.setState({ selectedNode: 'fct_order' });
    render(<ContextMenu />);
    const focused = () => document.activeElement?.getAttribute('aria-label');
    fireEvent.keyDown(document, { key: 'ArrowDown' });
    expect(focused()).toBe('Rename…');
    fireEvent.keyDown(document, { key: 'ArrowUp' });
    expect(focused()).toBe('Remove from Diagram');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(useEditorStore.getState().contextMenu).toBeNull();
    expect(useEditorStore.getState().selectedNode).toBe('fct_order');
  });

  it('shows no write on a read-only canvas', () => {
    openMenu({ readOnly: true, layer: 'gold' });
    render(<ContextMenu />);
    expect(items()).toEqual(['Show on Other Diagrams…', 'Reveal in Table Library', 'Open Table File', 'Copy Path']);
  });

  it('shows no Move Table… for a table with no layer of its own (YAML)', () => {
    openMenu();
    render(<ContextMenu />);
    expect(items()).not.toContain('Move Table…');
    expect(items()).toContain('Remove from Diagram');
  });
});

describe('several selected tables (#389)', () => {
  const tableNode = (name: string, selected: boolean, extra: Partial<TableFlowNode['data']> = {}): TableFlowNode => ({
    id: name, type: 'model', selected, position: { x: 0, y: 0 },
    data: { modelName: name, stage: 'logical', layer: 'gold', columns: [], isStub: false, ...extra },
  } as TableFlowNode);
  const noteNode = (id: string): AnnotationFlowNode => ({
    id: `annotation-${id}`, type: 'annotation', selected: true, position: { x: 0, y: 0 },
    data: { annotationId: id, text: 'note' },
  } as unknown as AnnotationFlowNode);

  /** Pan Mode, four tables on the diagram, three selected (Shift+click or Shift+drag), plus a note. */
  function openOn(clicked: string, options: { readOnly?: boolean; nodes?: Array<TableFlowNode | AnnotationFlowNode> } = {}): void {
    useEditorStore.setState({
      canvasMode: 'pan',
      domain: {
        schemaVersion: 5, domain: 'sales', layer: 'gold', stage: options.readOnly ? 'physical' : 'logical',
        models: ['dim_customer', 'dim_date', 'fct_order', 'fct_sale'].map((name) => ({ name, columns: [] })),
        relationships: [], viewConfig: { positions: {} }, readOnly: options.readOnly ?? false,
      } as unknown as DisplaySubjectArea,
      nodes: options.nodes ?? [
        tableNode('dim_customer', true), tableNode('dim_date', true), tableNode('fct_order', true),
        tableNode('fct_sale', false), noteNode('n1'),
      ],
    });
    useEditorStore.getState().openNodeContextMenu(20, 20, clicked);
  }

  it('right-clicking one of them removes them all in one message', () => {
    openOn('dim_date');
    render(<ContextMenu />);
    expect(screen.getByText('3 tables selected')).toBeTruthy();
    expect(items()).toEqual(['Remove 3 Tables from Diagram']);

    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove 3 Tables from Diagram' }));

    // Tables only: the selected note stays (the Delete key is the way to remove everything).
    expect(mockPostMessage).toHaveBeenCalledTimes(1);
    expect(mockPostMessage).toHaveBeenCalledWith({
      type: 'removeModels',
      payload: { modelNames: ['dim_customer', 'dim_date', 'fct_order'] },
    });
    expect(useEditorStore.getState().contextMenu).toBeNull();
  });

  it('right-clicking a table outside the selection is about that table alone', () => {
    openOn('fct_sale');
    render(<ContextMenu />);
    expect(screen.queryByText('3 tables selected')).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from Diagram' }));
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'removeModel', payload: { modelName: 'fct_sale' } });
  });

  it('one selected table keeps its own menu', () => {
    openOn('dim_date', { nodes: [tableNode('dim_date', true), tableNode('fct_order', false)] });
    render(<ContextMenu />);
    expect(items()).toContain('Remove from Diagram');
    expect(items()).toContain('Open Table File');
  });

  it('never counts a comparison ghost (a table only the other stage has)', () => {
    openOn('dim_date', {
      nodes: [tableNode('dim_date', true), tableNode('fct_order', true), tableNode('dim_ghost', true, { isGhost: true })],
    });
    render(<ContextMenu />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove 2 Tables from Diagram' }));
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'removeModels', payload: { modelNames: ['dim_date', 'fct_order'] } });
  });

  it('removes the selection as it is at the click, and says so', () => {
    openOn('dim_date');
    render(<ContextMenu />);
    // The diagram reloads while the menu waits: dim_customer is no longer selected.
    act(() => {
      useEditorStore.setState({ nodes: [tableNode('dim_customer', false), tableNode('dim_date', true), tableNode('fct_order', true)] });
    });
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove 2 Tables from Diagram' }));
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'removeModels', payload: { modelNames: ['dim_date', 'fct_order'] } });
  });

  it('offers no remove on a read-only canvas (the physical stage)', () => {
    openOn('dim_date', { readOnly: true });
    render(<ContextMenu />);
    expect(items()).toEqual(['Show on Other Diagrams…', 'Reveal in Table Library', 'Open Table File', 'Copy Path']);
  });
});

describe('Add Related Tables (#365)', () => {
  const CONTEXT: CanvasContext = {
    tableFiles: {},
    offDiagram: {
      fct_order: [
        { otherTable: 'dim_customer', columns: 'customer_key', cardinality: 'many-to-one', direction: 'out', otherTablePath: '.erd-studio/gold/tables/dim_customer.dbml' },
        // A second relationship to the same table: still one table.
        { otherTable: 'dim_customer', columns: 'ship_to_key → customer_key', cardinality: 'many-to-one', direction: 'out', otherTablePath: '.erd-studio/gold/tables/dim_customer.dbml' },
        { otherTable: 'fct_return', columns: 'order_key', cardinality: 'many-to-one', direction: 'in' },
        { otherTable: 'dim_date', columns: 'order_date_key → date_key', cardinality: 'many-to-one', direction: 'out' },
      ],
    },
  };

  it('counts the related tables off the diagram, not the relationships, and adds them all in one message', () => {
    // dim_date was added since the host worked the context out.
    openMenu({ context: CONTEXT, onDiagram: ['dim_date'] });
    render(<ContextMenu />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add Related Tables (2)' }));
    expect(mockPostMessage).toHaveBeenCalledTimes(1);
    expect(mockPostMessage).toHaveBeenCalledWith({
      type: 'addExistingModels',
      payload: { modelNames: ['dim_customer', 'fct_return'], sourcePaths: ['.erd-studio/gold/tables/dim_customer.dbml', ''] },
    });
    expect(useEditorStore.getState().contextMenu).toBeNull();
  });

  it('adds a single related table with addExistingModel', () => {
    openMenu({ context: CONTEXT, onDiagram: ['dim_customer', 'dim_date'] });
    render(<ContextMenu />);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Add Related Tables (1)' }));
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'addExistingModel', payload: { modelName: 'fct_return' } });
  });

  it('appears in a menu already open when the host\'s context arrives', () => {
    openMenu();
    render(<ContextMenu />);
    expect(items().some((label) => label.startsWith('Add Related Tables'))).toBe(false);
    act(() => useEditorStore.setState({ canvasContext: CONTEXT }));
    expect(items()).toContain('Add Related Tables (3)');
  });

  it('is not offered once every related table is on the diagram, without a context, or on the physical stage', () => {
    openMenu({ context: CONTEXT, onDiagram: ['dim_customer', 'fct_return', 'dim_date'] });
    render(<ContextMenu />);
    expect(items().some((label) => label.startsWith('Add Related Tables'))).toBe(false);
    cleanup();

    openMenu();
    render(<ContextMenu />);
    expect(items().some((label) => label.startsWith('Add Related Tables'))).toBe(false);
    cleanup();

    openMenu({ readOnly: true, context: CONTEXT });
    render(<ContextMenu />);
    expect(items().some((label) => label.startsWith('Add Related Tables'))).toBe(false);
  });
});

describe('the search\'s "Not on this diagram" count', () => {
  const row = (name: string, source: ExistingTablePreview['source'] = 'logical'): ExistingTablePreview =>
    ({ name, schema: '', description: '', columnCount: 0, source, sourcePath: '' });

  it('counts library tables off this diagram whose name holds the search, ignoring case', () => {
    const existing = [row('fct_order'), row('FCT_Return'), row('dim_customer'), row('fct_dbt_only', 'yml'), row('fct_here')];
    expect(otherProjectMatches(existing, ['fct_here'], 'FCT')).toBe(2);
    expect(otherProjectMatches(existing, [], '  ')).toBe(0);
    expect(otherProjectMatches(undefined, [], 'fct')).toBe(0);
  });

  it('says where they are', () => {
    expect(searchElsewhereLabel(3)).toBe('Not on this diagram — 3 in the project');
  });
});
