// @vitest-environment jsdom
/**
 * The Compare panel: what each button posts, what stays on screen once the
 * host has answered, and its place beside the Detail Panel (dev-host finding
 * 6: it moves left of it, and the zoom leaves the table in the part of the
 * canvas neither the panels nor the toolbar cover).
 *
 * Runs against the real editor store.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ fitView: vi.fn(), postMessage: vi.fn() }));
vi.mock('@xyflow/react', () => ({
  Panel: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={`react-flow__panel ${className ?? ''}`}>{children}</div>
  ),
  useReactFlow: () => ({
    fitView: mocks.fitView, getNodes: () => [], getViewport: () => ({ x: 0, y: 0, zoom: 1 }),
    getNodesBounds: () => ({ x: 0, y: 0, width: 0, height: 0 }),
  }),
}));
vi.mock('../../webview/hooks/useVsCodeApi', () => ({
  useVsCodeApi: () => ({ postMessage: mocks.postMessage, getState: vi.fn(), setState: vi.fn() }),
}));

import { useEditorStore } from '../../webview/store/editorStore';
import { ComparePanel, matchedText } from '../../webview/components/ComparePanel/ComparePanel';
import {
  COMPARE_PANEL_GAP_PX,
  DETAIL_PANEL_WIDTH_PX,
  FALLBACK_TOP_INSET_PX,
  MIN_FREE_CANVAS_PX,
  PANEL_MARGIN_PX,
} from '../../webview/lib/fitViewPadding';
import type { DiscrepancyReport } from '../../src/types/discrepancy';
import type { DisplaySubjectArea } from '../../src/types/display';

const state = () => useEditorStore.getState();

const subjectArea = (columns: Array<[string, string]> = [['total', 'float'], ['channel', 'varchar'], ['customer_id', 'int']]) => ({
  schemaVersion: 5, domain: 'sales', layer: 'gold', stage: 'logical', description: '',
  models: [
    { name: 'orders', schema: 'gold', description: '', columns: columns.map(([name, dataType]) => ({ name, dataType })) },
    { name: 'customers', schema: 'gold', description: '', columns: [] },
  ],
  relationships: [], viewConfig: {}, readOnly: false,
}) as unknown as DisplaySubjectArea;

type Difference = [name: string, status: string, source?: string, target?: string];
const EMAIL: Difference = ['email', 'missing', undefined, 'varchar'];
const PHONE: Difference = ['phone', 'missing', undefined, 'varchar'];
const TOTAL: Difference = ['total', 'type-mismatch', 'float', 'numeric'];
const CHANNEL: Difference = ['channel', 'extra', 'varchar'];
const CUSTOMER: Difference = ['customer_id', 'extra', 'int'];

const report = (columns: Difference[], linked = false): DiscrepancyReport => ({
  domain: 'sales', layer: 'gold', sourceStage: 'logical', targetStage: 'physical',
  models: [{ name: 'orders', status: 'matched', columns: columns.map(([name, status, sourceDataType, targetDataType]) => ({ name, status, sourceDataType, targetDataType })) }],
  relationships: linked ? [{ fromModel: 'orders', fromColumn: 'customer_id', toModel: 'customers', toColumn: 'customer_id', status: 'extra' }] : [],
  summary: {},
}) as unknown as DiscrepancyReport;
const ALL = report([EMAIL, PHONE, TOTAL, CHANNEL, CUSTOMER], true);

const section = (name: string) => within(screen.getByRole('region', { name }));
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement;
const posted = () => mocks.postMessage.mock.calls.map(([m]) => m as { type: string; payload?: unknown });
const panel = () => document.querySelector('.compare-panel') as HTMLElement;
const ticks = () => (screen.getAllByRole('checkbox') as HTMLInputElement[]).map((box) => box.checked);

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => { run(); return 0; });
  mocks.fitView.mockClear();
  mocks.postMessage.mockClear();
  useEditorStore.setState(useEditorStore.getInitialState(), true);
  state().setDomain(subjectArea());
  state().setDiscrepancyVisible(true);
  state().setDiscrepancyReport(ALL, 'copilot');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Compare: missing from your design', () => {
  it('counts what differs, and Add sends that one difference', () => {
    render(<ComparePanel />);
    expect(screen.getByRole('heading', { name: '6 differences from dbt' })).toBeTruthy();
    fireEvent.click(button('Add email to your design'));
    expect(posted()).toEqual([{ type: 'applyCompareChanges', payload: { kind: 'take', keys: ['col:orders:email'] } }]);
    // Until the host answers, a second press does nothing.
    expect(button('Add email to your design').disabled).toBe(true);
  });

  it('Add all sends the lot at once; the rows stay, reading Added, and Undo opens them again', () => {
    render(<ComparePanel />);
    fireEvent.click(button('Add all 2'));
    expect(posted()).toEqual([{ type: 'applyCompareChanges', payload: { kind: 'take', keys: ['col:orders:email', 'col:orders:phone'] } }]);

    act(() => {
      state().setDomain(subjectArea([['total', 'float'], ['channel', 'varchar'], ['customer_id', 'int'], ['email', 'varchar'], ['phone', 'varchar']]));
      state().setDiscrepancyReport(report([TOTAL, CHANNEL, CUSTOMER], true));
    });
    expect(section('Missing from your design').getAllByText('Added')).toHaveLength(2);
    expect(screen.getByRole('heading', { name: '4 differences from dbt' })).toBeTruthy();

    act(() => {
      state().setDomain(subjectArea());
      state().setDiscrepancyReport(ALL);
    });
    expect(button('Add all 2').disabled).toBe(false);
  });

  it('a refused change gives the button back', () => {
    render(<ComparePanel />);
    fireEvent.click(button('Add email to your design'));
    act(() => state().recordError('host', 'Failed to change your design'));
    expect(button('Add email to your design').disabled).toBe(false);
  });

  it('"Remove from dbt instead" sends it with the request, not to the design', () => {
    render(<ComparePanel />);
    fireEvent.click(button('More for email'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from dbt instead' }));
    expect(section('Missing from your design').getByText('To remove from dbt')).toBeTruthy();
    expect(posted()).toEqual([]);
    fireEvent.click(button('Ask Copilot to update dbt'));
    expect(posted()).toEqual([{ type: 'requestDbtChanges', payload: { to: 'copilot', keys: expect.arrayContaining(['col:orders:email', 'col:orders:channel']) } }]);
  });
});

describe('Compare: different type', () => {
  it('Use changes the design, Keep adds the row to the request', () => {
    render(<ComparePanel />);
    const type = () => section('Different type');
    fireEvent.click(type().getByRole('button', { name: /Keep/ }));
    expect(posted()).toEqual([]);
    expect(type().getByText('Goes to dbt')).toBeTruthy();
    expect(screen.getByText(/^4 changes, written out for you/)).toBeTruthy();

    fireEvent.click(type().getByRole('button', { name: /Use/ }));
    expect(posted()).toEqual([{ type: 'applyCompareChanges', payload: { kind: 'take', keys: ['col:orders:total'] } }]);
    expect(screen.getByText(/^3 changes, written out for you/)).toBeTruthy();
  });
});

describe('Compare: missing from dbt', () => {
  it('starts ticked; unticking a column unticks the relationship on it; Untick all stops the button', () => {
    render(<ComparePanel />);
    expect(ticks()).toEqual([true, true, true]);
    fireEvent.click(screen.getByRole('checkbox', { name: /customer_id int/ }));
    expect(ticks()).toEqual([true, false, false]);
    fireEvent.click(button('Tick all'));
    expect(ticks()).toEqual([true, true, true]);
    fireEvent.click(button('Untick all'));
    expect(ticks()).toEqual([false, false, false]);
    expect(button('Ask Copilot to update dbt').disabled).toBe(true);
    expect(screen.getByText('Tick what dbt should change.')).toBeTruthy();
  });

  it('"Remove from your design" is the design\'s change', () => {
    render(<ComparePanel />);
    fireEvent.click(button('More for channel'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from your design' }));
    expect(posted()).toEqual([{ type: 'applyCompareChanges', payload: { kind: 'remove', keys: ['col:orders:channel'] } }]);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('names another assistant, reads the request first, then says where it went', () => {
    render(<ComparePanel />);
    fireEvent.click(button('Choose another assistant'));
    expect(within(screen.getByRole('menu')).getAllByRole('menuitemradio').map((i) => i.textContent))
      .toEqual(['Copilot Chatopens the chat', 'Claude Codeopens it', 'Codexcopy and paste', 'Gemini CLIcopy and paste', 'Cursorcopy and paste']);
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Codex/ }));
    expect(button('Copy request for Codex')).toBeTruthy();

    fireEvent.click(button('Choose another assistant'));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Read the request first' }));
    expect(posted().at(-1)).toMatchObject({ type: 'requestDbtChanges', payload: { to: 'read' } });
    act(() => state().setDbtRequest({ to: 'read', text: 'Update this dbt project', changes: 3 }));
    expect(screen.getByText('Update this dbt project')).toBeTruthy();
    fireEvent.click(button('Copy'));
    expect(posted().at(-1)).toMatchObject({ payload: { to: 'copy' } });
    fireEvent.click(button('Back to the differences'));

    act(() => state().setDbtRequest({ to: 'codex', changes: 3 }));
    expect(screen.getByRole('status').textContent).toContain('3 changes copied for Codex');
    fireEvent.click(button('Check now'));
    expect(posted().at(-1)).toEqual({ type: 'refreshManifest' });
    expect(button('Copy request for Codex')).toBeTruthy();
  });

  it('a tick changed after sending offers the request again', () => {
    render(<ComparePanel />);
    act(() => state().setDbtRequest({ to: 'copilot', changes: 3 }));
    expect(screen.getByText('3 changes in Copilot Chat')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /channel/ }));
    expect(button('Ask Copilot to update dbt')).toBeTruthy();
  });
});

describe('Compare: nothing left', () => {
  it('says the two match and stops comparing', () => {
    render(<ComparePanel />);
    act(() => { state().setDiscrepancyVisible(false); state().setDiscrepancyVisible(true); state().setDiscrepancyReport(report([])); });
    expect(screen.getByRole('heading', { name: 'Your design and dbt match' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Stop comparing' })[1]);
    expect(posted()).toEqual([{ type: 'toggleDiscrepancy', payload: { enabled: false } }]);
    expect(panel()).toBeNull();
  });

  it('never says all match when a file did not read', () => {
    expect(matchedText(3, 1)).toBe('The 2 tables that could be read have the same columns, types and relationships in both.');
    expect(matchedText(1, 1)).toBe('No table on this diagram could be read.');
    expect(matchedText(0, 0)).toBe('This diagram has no tables yet.');
  });
});

describe('Compare asked for on the Physical tab', () => {
  it('starts once the design is on screen, and only once', () => {
    state().setDiscrepancyVisible(false);
    state().setDomain({ ...subjectArea(), stage: 'physical' } as DisplaySubjectArea);
    render(<ComparePanel />);
    act(() => state().setComparePending(true));
    expect(posted()).toEqual([]);
    act(() => state().setDomain(subjectArea()));
    expect(posted()).toEqual([{ type: 'toggleDiscrepancy', payload: { enabled: true, compareAgainst: 'physical' } }]);
    expect(state()).toMatchObject({ comparePending: false, discrepancyVisible: true });
  });
});

describe('Compare beside the Detail Panel', () => {
  const showOrders = () => fireEvent.click(section('Missing from your design').getByRole('button', { name: 'orders' }));
  const sized = (el: Element, width: number) => {
    el.getBoundingClientRect = () => ({ width, height: 700, top: 0, left: 0, right: width, bottom: 700 }) as DOMRect;
  };

  it('a table\'s name selects and opens it on the diagram, clear of the panel', () => {
    render(<ComparePanel />);
    sized(document.querySelector('.compare-panel__frame')!, 340);
    showOrders();
    expect(state().selectedNode).toBe('orders');
    expect(state().expandedNodes.has('orders')).toBe(true);
    expect(state().detailPanelOpen).toBe(false);
    expect(mocks.fitView).toHaveBeenCalledTimes(1);
    const { nodes, padding } = mocks.fitView.mock.calls[0][0];
    expect(nodes).toEqual([{ id: 'orders' }]);
    expect(padding).toEqual({ top: `${FALLBACK_TOP_INSET_PX}px`, right: `${340 + 2 * PANEL_MARGIN_PX}px`, bottom: 0.1, left: 0.1 });
  });

  it('moves left of an open Detail Panel, and the zoom leaves both clear', () => {
    state().selectNode('orders');
    state().setDetailPanelOpen(true);
    render(<ComparePanel />);
    expect(panel().className).toContain('compare-panel--beside-detail');
    sized(document.querySelector('.compare-panel__frame')!, 340);
    showOrders();
    const right = DETAIL_PANEL_WIDTH_PX + PANEL_MARGIN_PX + COMPARE_PANEL_GAP_PX + 340 + PANEL_MARGIN_PX;
    expect(mocks.fitView.mock.calls[0][0].padding.right).toBe(`${right}px`);
  });

  it('opening and closing the Detail Panel while comparing moves it there and back', () => {
    render(<ComparePanel />);
    expect(panel().className).not.toContain('compare-panel--beside-detail');
    act(() => { state().selectNode('orders'); state().setDetailPanelOpen(true); });
    expect(panel().className).toContain('compare-panel--beside-detail');
    act(() => state().setDetailPanelOpen(false));
    expect(panel().className).not.toContain('compare-panel--beside-detail');
  });

  it('on a narrow canvas it keeps its corner, and the zoom still leaves room for the table', () => {
    const flow = document.createElement('div');
    flow.className = 'react-flow';
    sized(flow, 750);
    document.body.appendChild(flow);
    try {
      state().selectNode('orders');
      state().setDetailPanelOpen(true);
      render(<ComparePanel />, { container: flow.appendChild(document.createElement('div')) });
      expect(panel().className).not.toContain('compare-panel--beside-detail');
      showOrders();
      const right = parseFloat(mocks.fitView.mock.calls[0][0].padding.right);
      expect(750 * 0.9 - right).toBeGreaterThanOrEqual(MIN_FREE_CANVAS_PX);
    } finally {
      cleanup();
      flow.remove();
    }
  });
});
