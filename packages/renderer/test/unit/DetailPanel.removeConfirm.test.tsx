// @vitest-environment jsdom
/**
 * The detail panel's "Remove from Diagram" acts at once: the canvas's toast
 * offers Undo, and the table's file stays in the Table Library. The role picker
 * is the "Table role" field, with plain names for the gold roles (keys
 * unchanged).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ReactFlowProvider } from '@xyflow/react';
import { TABLE_ROLE_VALUES } from '@erd-studio/core';
import type { DisplaySubjectArea } from '@erd-studio/core';
import { createCanvasStore, CanvasStoreProvider } from '../../src/store/editorStore';
import { CanvasEnvironmentProvider, NOOP_CANVAS_HOST } from '../../src/host/canvasEnvironment';
import { DetailPanel } from '../../src/components/DetailPanel/DetailPanel';
import { ROLE_OPTIONS } from '../../src/lib/roleOptions';

const col = (name: string, isPrimaryKey = false) => ({ name, dataType: 'bigint', description: '', isPrimaryKey, isForeignKey: false, isNaturalKey: false });
const rel = { fromModel: 'fct_order', fromColumn: 'customer_key', toModel: 'dim_customer', toColumn: 'customer_key', cardinality: 'many-to-one' as const };

function domainWith(extra: Partial<DisplaySubjectArea>, relationships: DisplaySubjectArea['relationships'] = [rel]): DisplaySubjectArea {
  return {
    schemaVersion: 5, domain: 'sales', layer: 'gold', stage: 'logical', description: '', viewConfig: {}, readOnly: false, positionDraggable: true,
    models: [
      { name: 'fct_order', schema: '', description: '', columns: [col('order_key', true), col('customer_key')] },
      { name: 'dim_customer', schema: '', description: '', columns: [col('customer_key', true)] },
    ],
    relationships,
    ...extra,
  } as DisplaySubjectArea;
}

afterEach(cleanup);

describe('DetailPanel — Remove from Diagram', () => {
  it('says "diagram", never "subject area"', () => {
    const store = createCanvasStore({ domain: domainWith({ relationshipsInDiagramFile: false }), selectedNode: 'fct_order', detailPanelOpen: true });
    const { container } = render(<CanvasStoreProvider store={store}><ReactFlowProvider><DetailPanel /></ReactFlowProvider></CanvasStoreProvider>);
    expect(screen.getByRole('button', { name: 'Remove this table from this diagram' }).textContent).toBe('Remove from Diagram');
    expect(container.textContent).not.toMatch(/subject area/i);
  });

  it('removes at once, with no question first, and closes the panel', () => {
    const posted: unknown[] = [];
    const store = createCanvasStore({ domain: domainWith({}), selectedNode: 'fct_order', detailPanelOpen: true });
    render(
      <CanvasEnvironmentProvider host={{ ...NOOP_CANVAS_HOST, postMessage: (message) => { posted.push(message); } }}>
        <CanvasStoreProvider store={store}><ReactFlowProvider><DetailPanel /></ReactFlowProvider></CanvasStoreProvider>
      </CanvasEnvironmentProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Remove this table from this diagram' }));
    expect(posted).toEqual([{ type: 'removeModel', payload: { modelName: 'fct_order' } }]);
    expect(store.getState().selectedNode).toBeNull();
  });
});

describe('Table role picker', () => {
  it('is labelled "Table role" and names the gold roles plainly, keeping their keys', () => {
    const store = createCanvasStore({ domain: domainWith({}), selectedNode: 'fct_order', detailPanelOpen: true });
    render(<CanvasStoreProvider store={store}><ReactFlowProvider><DetailPanel /></ReactFlowProvider></CanvasStoreProvider>);
    // No type set yet: it sits under the folded "Modelling detail (optional)".
    fireEvent.click(screen.getByRole('button', { name: /Modelling detail/ }));
    const select = screen.getByRole('combobox', { name: 'Table role' }) as HTMLSelectElement;
    const options = [...select.options].map((o) => [o.value, o.textContent]);
    expect(options).toContainEqual(['gold-fact', 'Pre-joined fact']);
    expect(options).toContainEqual(['gold-dim', 'Flattened dimension']);
    expect(options).toContainEqual(['domain-dim', 'Local dimension']);
    expect(ROLE_OPTIONS.map((o) => o.label).join(' ')).not.toMatch(/\bGold\b|\bDomain\b/);
  });

  it('offers the roles in core\'s order (the role field\'s choices)', () => {
    expect(ROLE_OPTIONS.map((o) => o.value)).toEqual([...TABLE_ROLE_VALUES]);
  });
});
