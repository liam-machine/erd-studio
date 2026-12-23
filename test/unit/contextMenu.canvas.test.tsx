// @vitest-environment jsdom
/**
 * The canvas's other right-click menus (`webview/components/ContextMenu`):
 * the empty canvas (add something here, then lay out and look), a
 * relationship (said as a sentence, edited, removed at once) and a note.
 * A table's menu: `contextMenu.tableActions.test.tsx`. Also the words both
 * sentences use and the "?" panel's shortcut list.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';

const mockPostMessage = vi.hoisted(() => vi.fn());
vi.mock('../../webview/hooks/useVsCodeApi', () => ({
  useVsCodeApi: () => ({ postMessage: mockPostMessage, getState: vi.fn(), setState: vi.fn() }),
}));

import { ContextMenu, canvasMenu } from '../../webview/components/ContextMenu/ContextMenu';
import { useEditorStore } from '../../webview/store/editorStore';
import { canvasShortcuts } from '../../webview/lib/shortcutList';
import { relationshipColumnsSentence, relationshipSentence } from '../../src/types/relationshipWording';
import type { FkEdgeData } from '@erd-studio/renderer/editor';
import type { DisplaySubjectArea } from '../../src/types/display';

const initialStoreState = useEditorStore.getState();
const REL = { fromModel: 'fct_sales', fromColumn: 'store_key', toModel: 'dim_store', toColumn: 'store_key', cardinality: 'many-to-one' as const };
const ENDS = { fromModel: 'fct_sales', fromColumn: 'store_key', toModel: 'dim_store', toColumn: 'store_key' };

function load(options: { readOnly?: boolean; tables?: string[] } = {}): void {
  useEditorStore.setState({
    domain: {
      schemaVersion: 7, domain: 'sales', layer: 'gold', stage: options.readOnly ? 'physical' : 'logical',
      models: (options.tables ?? ['fct_sales', 'dim_store']).map((name) => ({ name, columns: [] })),
      relationships: [REL],
      viewConfig: { positions: {}, annotations: [{ id: 'n1', text: 'one', x: 0, y: 0 }] },
      readOnly: options.readOnly ?? false,
    } as unknown as DisplaySubjectArea,
  });
}

const show = () => render(<ReactFlowProvider><ContextMenu /></ReactFlowProvider>);
const pick = (name: string, role = 'menuitem') => fireEvent.click(screen.getByRole(role, { name }));
const names = () => screen.queryAllByRole('menuitem').map((b) => b.getAttribute('aria-label') ?? b.textContent);

beforeEach(() => {
  useEditorStore.setState(initialStoreState, true);
  mockPostMessage.mockClear();
});
afterEach(() => cleanup());

describe('the empty canvas\'s menu', () => {
  it('adds first, then lays out and looks; a read-only canvas only looks', () => {
    const labels = (options: Parameters<typeof canvasMenu>[0]) => canvasMenu(options).map((g) => g.map((e) => e.label));
    expect(labels({ readOnly: false, tables: 2 })).toEqual([
      ['New Table', 'Add Existing Tables…', 'New Relationship…', 'New Note'],
      ['Auto Layout', 'Fit to Screen', 'Select Several Tables'],
    ]);
    expect(labels({ readOnly: true, tables: 2 })).toEqual([['Auto Layout', 'Fit to Screen']]);
  });

  it('greys what needs a table on a diagram with none', () => {
    expect(canvasMenu({ readOnly: false, tables: 0 }).flat().filter((e) => e.disabled).map((e) => e.id))
      .toEqual(['newRelationship', 'autoLayout', 'fit', 'selectTables']);
  });

  it.each([
    ['New Table', 'newModelDialogOpen'],
    ['Add Existing Tables…', 'addExistingModelDialogOpen'],
    ['New Relationship…', 'newFkDialogOpen'],
  ] as const)('%s opens its dialog', (label, open) => {
    load();
    useEditorStore.getState().openCanvasContextMenu(30, 40);
    show();
    pick(label);
    expect(useEditorStore.getState()[open]).toBe(true);
    expect(useEditorStore.getState().contextMenu).toBeNull();
  });

  it('New Note adds one where the menu opened and starts typing in it', () => {
    load();
    useEditorStore.getState().openCanvasContextMenu(30, 40);
    show();
    pick('New Note');
    const [message] = mockPostMessage.mock.calls[0];
    expect(message).toEqual({ type: 'addAnnotation', payload: { id: expect.any(String), text: '', x: 30, y: 40 } });
    expect(useEditorStore.getState().editingAnnotationId).toBe(message.payload.id);
  });

  it('Select Several Tables turns on the box selection', () => {
    load();
    useEditorStore.getState().openCanvasContextMenu(30, 40);
    show();
    pick('Select Several Tables');
    expect(useEditorStore.getState().canvasMode).toBe('select');
  });
});

describe('a relationship\'s menu', () => {
  const open = (data: Partial<FkEdgeData> = {}, readOnly = false) => {
    load({ readOnly });
    useEditorStore.setState({ contextMenu: { type: 'edge', x: 10, y: 10, data: { ...REL, ...data } as FkEdgeData } });
    show();
  };

  it('says the relationship in words and removes it at once', () => {
    open();
    expect(screen.getByText('Many fct_sales to one dim_store')).toBeTruthy();
    expect(screen.getByText('store_key points to store_key')).toBeTruthy();
    expect(names()).toEqual(['Edit Relationship…', 'Change Kind…', 'Swap Direction', 'Remove Relationship']);
    pick('Remove Relationship');
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'removeRelationship', payload: ENDS });
    expect(useEditorStore.getState().contextMenu).toBeNull();
  });

  it('Change Kind… unfolds the kinds with the current one ticked; picking it again changes nothing', () => {
    open();
    pick('Change Kind…');
    expect(screen.getByRole('menuitemradio', { name: 'Many-to-one' }).getAttribute('aria-checked')).toBe('true');
    pick('One-to-one', 'menuitemradio');
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'updateRelationship', payload: { ...ENDS, cardinality: 'one-to-one' } });
    cleanup();
    mockPostMessage.mockClear();
    open();
    pick('Change Kind…');
    pick('Many-to-one', 'menuitemradio');
    expect(mockPostMessage).not.toHaveBeenCalled();
    expect(useEditorStore.getState().contextMenu).toBeNull();
  });

  it('Swap Direction makes the other table the many side; a one-to-one has nothing to swap', () => {
    open();
    pick('Swap Direction');
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'updateRelationship', payload: { ...ENDS, cardinality: 'one-to-many' } });
    cleanup();
    open({ cardinality: 'one-to-one' });
    expect(names()).not.toContain('Swap Direction');
  });

  it('a read-only canvas, and a line only the other stage has, only say what it is', () => {
    open({}, true);
    expect(names()).toEqual([]);
    cleanup();
    open({ discrepancyStatus: 'missing' });
    expect(names()).toEqual([]);
    expect(screen.getByText(/Only in the other stage/)).toBeTruthy();
  });
});

describe('a note\'s menu', () => {
  it('removes the note at once', () => {
    load();
    useEditorStore.setState({ contextMenu: { type: 'annotation', x: 10, y: 10, annotationId: 'n1' } });
    show();
    pick('Remove Note');
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'removeAnnotation', payload: { id: 'n1' } });
  });
});

describe('a relationship in words', () => {
  it('names the many side first whichever way it is stored', () => {
    expect(relationshipSentence(REL)).toBe('Many fct_sales to one dim_store');
    expect(relationshipSentence({ ...REL, cardinality: 'one-to-many' })).toBe('Many dim_store to one fct_sales');
    expect(relationshipColumnsSentence({ ...REL, toColumn: 'id' })).toBe('store_key points to id');
    expect(relationshipColumnsSentence({ ...REL, toColumn: 'id', cardinality: 'one-to-many' })).toBe('id points to store_key');
    expect(relationshipColumnsSentence({ ...REL, toColumn: 'id', cardinality: 'many-to-many' })).toBe('store_key matches id');
  });
});

describe('the "?" panel\'s shortcuts', () => {
  it('uses the platform\'s keys, and names the stages only where there are two', () => {
    const keys = (options: Parameters<typeof canvasShortcuts>[0]) => Object.fromEntries(canvasShortcuts(options).map((s) => [s.label, s.keys]));
    expect(keys({ mac: true, dbt: true })).toMatchObject({ 'Search tables': '⌘F', 'Logical / Physical': '⌥1 / ⌥2' });
    expect(keys({ mac: false, dbt: false })['Search tables']).toBe('Ctrl+F');
    expect(keys({ mac: false, dbt: false })).not.toHaveProperty('Logical / Physical');
  });
});
