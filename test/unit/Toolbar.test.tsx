// @vitest-environment jsdom
/**
 * Toolbar component tests — the layout-dirty button, and the top-right corner.
 *
 * Verifies that:
 *  - The button starts clean (layout icon, no dirty class)
 *  - Changing any layout option marks it dirty (↺ icon, dirty class)
 *  - Running the layout clears the dirty flag
 *  - Export, Open file and Send feedback are in the "…" menu
 *  - View holds every view preference, dbt everything about the dbt project
 *  - Without a dbt project (`logicalOnly`) the stage tabs and the dbt menu
 *    are not rendered
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, act } from '@testing-library/react';

// ---------------------------------------------------------------------------
// Mocks — must be declared before any import that transitively loads them
// ---------------------------------------------------------------------------

// Hoist mockRunElkLayout so it's accessible inside vi.mock factories (which are hoisted)
const mockRunElkLayout = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ model_a: { x: 10, y: 20 } }),
);

// Prevent acquireVsCodeApi() from throwing at module load time. One shared
// postMessage so a test can see what the toolbar sent.
const mockPostMessage = vi.hoisted(() => vi.fn());
vi.mock('../../webview/hooks/useVsCodeApi', () => ({
  useVsCodeApi: () => ({
    postMessage: mockPostMessage,
    getState: vi.fn(),
    setState: vi.fn(),
  }),
}));

// Minimal React Flow surface used by Toolbar.
const mockFitView = vi.hoisted(() => vi.fn());
vi.mock('@xyflow/react', () => ({
  Panel: ({ children, className }: { children: React.ReactNode; className?: string }) => <div className={className}>{children}</div>,
  useReactFlow: () => ({
    fitView: mockFitView,
    getNode: vi.fn(),
  }),
  useNodesInitialized: () => true, // useRevealRelationship
}));

vi.mock('../../webview/components/Toolbar/StageTabs', () => ({
  StageTabs: () => <div data-testid="stage-tabs" />,
}));

vi.mock('../../webview/lib/elkLayout', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../webview/lib/elkLayout')>();
  return { ...actual, runElkLayout: mockRunElkLayout };
});

// ---------------------------------------------------------------------------
// Minimal store state — selectors are applied to this object
// ---------------------------------------------------------------------------

const noop = vi.fn();

const mockSubjectArea = {
  domain: 'test',
  layer: 'silver',
  stage: 'logical' as const,
  models: [{ name: 'model_a', columns: [], relationships: [] }],
  relationships: [],
  viewConfig: { positions: {}, layoutOptions: {} },
  readOnly: false,
};

const mockStoreState: Record<string, unknown> = {
  domain: mockSubjectArea,
  setDomain: vi.fn(),
  setNewModelDialogOpen: noop,
  setNewFkDialogOpen: noop,
  setAddExistingModelDialogOpen: noop,
  searchQuery: '',
  setSearchQuery: noop,
  selectNode: noop,
  setDetailPanelOpen: noop,
  registerSearchFocus: noop,
  registerAutoLayout: noop,
  pendingAutoLayout: false,
  setPendingAutoLayout: noop,
  discrepancyVisible: false,
  discrepancyCompareStage: null,
  setDiscrepancyVisible: noop,
  setDiscrepancyCompareStage: noop,
  setComparePending: noop,
  setToastMessage: vi.fn(),
  recordError: vi.fn(),
  setFeedbackDialogOpen: vi.fn(),
  logicalOnly: false,
};

vi.mock('../../webview/store/editorStore', () => ({
  useEditorStore: (selector: (s: typeof mockStoreState) => unknown) =>
    selector(mockStoreState),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

import { Toolbar, NO_TABLES_FOR_RELATIONSHIP, layerBoundWording } from '../../webview/components/Toolbar/Toolbar';
import { compareWording } from '../../webview/components/Toolbar/useCompare';
import { menuShift } from '../../webview/components/Toolbar/useToolbarMenu';
import type { TableFlowNode, FkFlowEdge } from '@erd-studio/renderer/editor';

function makeNode(id: string): TableFlowNode {
  return {
    id,
    type: 'model',
    position: { x: 0, y: 0 },
    data: {
      modelName: id,
      stage: 'logical',
      layer: 'silver',
      columns: [],
    },
  };
}

const defaultProps = {
  nodes: [makeNode('model_a')],
  edges: [] as FkFlowEdge[],
};

function layoutButton() {
  return screen.getByRole('button', { name: /auto-layout nodes/i });
}

function caretButton() {
  return screen.getByRole('button', { name: /layout settings/i });
}

function openOptionsPanel() {
  fireEvent.click(caretButton());
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Toolbar layout-dirty button', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRunElkLayout.mockResolvedValue({ model_a: { x: 10, y: 20 } });
  });

  it('starts clean — shows the layout icon and no dirty class', () => {
    render(<Toolbar {...defaultProps} />);
    const btn = layoutButton();
    expect(btn.querySelector('[data-icon="layout"]')).not.toBeNull();
    expect(btn.className).not.toContain('dirty');
  });

  it('becomes dirty when cluster-by option changes', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    // "Join depth" is the text of the depth strategy button
    fireEvent.click(screen.getByRole('button', { name: 'Join depth' }));
    const btn = layoutButton();
    expect(btn.querySelector('[data-icon="relayout"]')).not.toBeNull();
    expect(btn.className).toContain('dirty');
  });

  it('becomes dirty when direction changes', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    fireEvent.click(screen.getByRole('button', { name: '↓' }));
    expect(layoutButton().className).toContain('dirty');
  });

  it('becomes dirty when spacing preset changes', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    fireEvent.click(screen.getByRole('button', { name: 'L' }));
    expect(layoutButton().className).toContain('dirty');
  });

  it('becomes dirty when tables-per-column changes', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    const input = screen.getByRole('spinbutton');
    fireEvent.change(input, { target: { value: '3' } });
    expect(layoutButton().className).toContain('dirty');
  });

  it('clears dirty flag after layout runs successfully', async () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    fireEvent.click(screen.getByRole('button', { name: '↓' }));
    expect(layoutButton().className).toContain('dirty');

    await act(async () => {
      fireEvent.click(layoutButton());
    });

    expect(layoutButton().querySelector('[data-icon="layout"]')).not.toBeNull();
    expect(layoutButton().className).not.toContain('dirty');
  });

  it('Escape closes the layout settings popover and returns focus to the caret', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    const popover = document.querySelector('.toolbar__lp') as HTMLElement;
    expect(popover).not.toBeNull();
    // Focus inside the popover, as a keyboard user would be.
    const inner = popover.querySelector('button') as HTMLButtonElement;
    inner.focus();
    const canvasKeydown = vi.fn();
    document.addEventListener('keydown', canvasKeydown);

    fireEvent.keyDown(inner, { key: 'Escape' });

    expect(document.querySelector('.toolbar__lp')).toBeNull();
    expect(caretButton().getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(caretButton());
    // The canvas shortcut handler (which would clear the selection) never sees it.
    expect(canvasKeydown).not.toHaveBeenCalled();
    document.removeEventListener('keydown', canvasKeydown);
  });

  it('Escape with focus on the caret also closes the popover', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    caretButton().focus();
    fireEvent.keyDown(caretButton(), { key: 'Escape' });
    expect(document.querySelector('.toolbar__lp')).toBeNull();
  });

  it('dirty button title changes to warn about pending options', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    fireEvent.click(screen.getByRole('button', { name: 'L' }));
    expect(layoutButton().title).toMatch(/options changed/i);
  });

  it('clean button title describes auto-layout', () => {
    render(<Toolbar {...defaultProps} />);
    expect(layoutButton().title).toMatch(/auto-layout/i);
  });

  it('re-enables the button and raises a toast when layout fails (H28)', async () => {
    mockRunElkLayout.mockRejectedValueOnce(new Error('ELK layout worker crashed: boom'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<Toolbar {...defaultProps} />);

    await act(async () => {
      fireEvent.click(layoutButton());
    });

    expect(layoutButton().hasAttribute('disabled')).toBe(false);
    expect(layoutButton().textContent).not.toContain('Running');
    // #294: plain words by the failure's class (a dead worker is a bug), with its buttons; never "ELK" or the error's text.
    expect(mockStoreState.setToastMessage).toHaveBeenCalledWith(
      "ERD Studio couldn't arrange this diagram. Your tables are where they were. This is a bug in ERD Studio, not a problem with your files.",
      ['retryLayout', 'layoutFeedback'],
    );
    consoleSpy.mockRestore();
  });

  it('a failed layout reports its class and size buckets, and leaves a fixed line for Send Feedback', async () => {
    mockRunElkLayout.mockRejectedValueOnce(new Error('org.eclipse.elk.graph.json.JsonImportException: Referenced shape does not exist: dim_customer'));
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockPostMessage.mockClear();
    mockStoreState.recordError.mockClear();
    render(<Toolbar {...defaultProps} />);

    await act(async () => {
      fireEvent.click(layoutButton());
    });

    const finished = mockPostMessage.mock.calls.map(([m]) => m).find((m) => m?.type === 'layoutFinished');
    expect(finished.payload).toMatchObject({ ok: false, failure: 'input', tableBucket: 'under50', relBucket: 'under100' });
    expect(finished.payload.exhausted).toBeUndefined();
    expect(finished.payload.rung).toBeUndefined();
    // The message and the real counts travel in `log` only (the extension's own log).
    expect(finished.payload.log.message).toContain('JsonImportException');
    expect(Number.isInteger(finished.payload.log.tables)).toBe(true);
    const { log: _log, ...telemetryBound } = finished.payload;
    expect(JSON.stringify(telemetryBound)).not.toMatch(/dim_customer|JsonImportException/);
    // Send Feedback's recent canvas errors: class, buckets and how far the fallbacks got, in fixed words.
    expect(mockStoreState.recordError).toHaveBeenCalledTimes(1);
    const [source, line] = mockStoreState.recordError.mock.calls[0];
    expect(source).toBe('layout');
    expect(line).toMatch(/^Auto layout failed \(class input, tables under50, relationships under100, no fallback tried, ran (under1s|1to5s)\)$/);
    consoleSpy.mockRestore();
  });

  // the reporter (2026-11-12): a degraded layout must say so, on the canvas and in the ERD Studio output.
  it('a layout that dropped the grouping says so, and sends what happened for the log', async () => {
    mockRunElkLayout.mockImplementationOnce(async (_nodes, _edges, _options, _strategy, hooks) => {
      hooks?.onFallbackRung?.(3);
      hooks?.onOutcome?.({ step: 'ungrouped', grouping: 'depth', bands: 'off', reason: 'Maximum call stack size exceeded' });
      return {};
    });
    mockPostMessage.mockClear();
    mockStoreState.setToastMessage.mockClear();
    render(<Toolbar {...defaultProps} />);

    await act(async () => {
      fireEvent.click(layoutButton());
    });

    const finished = mockPostMessage.mock.calls.map(([m]) => m).find((m) => m?.type === 'layoutFinished');
    expect(finished.payload).toMatchObject({ ok: true, rung: 3 });
    expect(finished.payload.log.message).toBe('used the fallback with grouping off (asked for grouping depth); the default layout failed: Maximum call stack size exceeded');
    expect(mockStoreState.setToastMessage).toHaveBeenCalledWith(expect.stringMatching(/^Grouping by Join depth failed on this diagram, so it was laid out with no grouping/), []);
  });

  it('a layout that worked as asked shows no notice and sends no log', async () => {
    mockRunElkLayout.mockImplementationOnce(async (_nodes, _edges, _options, _strategy, hooks) => {
      hooks?.onOutcome?.({ step: 'default', grouping: 'depth', bands: 'partitioned' });
      return {};
    });
    mockPostMessage.mockClear();
    mockStoreState.setToastMessage.mockClear();
    render(<Toolbar {...defaultProps} />);

    await act(async () => {
      fireEvent.click(layoutButton());
    });

    const finished = mockPostMessage.mock.calls.map(([m]) => m).find((m) => m?.type === 'layoutFinished');
    expect(finished.payload.ok).toBe(true);
    expect(finished.payload.log).toBeUndefined();
    expect(mockStoreState.setToastMessage).not.toHaveBeenCalled();
  });

  // "None works but I don't know if it actually does something": picking a
  // grouping only marks the layout as changed until Re-apply Layout is pressed.
  it('after a grouping is picked, the description says to press Re-apply Layout', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    expect(screen.queryByText(/Press Re-apply Layout/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    // The reminder is its own line under the description (glass restyle).
    expect(screen.getByText('No grouping. Tables are placed freely to reduce line crossings.')).toBeTruthy();
    expect(screen.getByText('Press Re-apply Layout to use these choices.').className).toContain('toolbar__lp-desc--reminder');
  });

  // Real-app check (2026-11-12): Table type -> None -> Re-apply moved nothing
  // and said nothing, because with no table types the two are the same layout.
  it('picking Table type or None on tables with no table types says they arrange the same way', () => {
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Table type' }));
    expect(screen.getByText(/These tables have no table types to group by, so Table type and None arrange them the same way\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    expect(screen.getByText(/These tables have no table types to group by, so Table type and None arrange them the same way\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Join depth' }));
    expect(screen.queryByText(/no table types to group by/)).toBeNull();
  });

  it('does not say so when the tables have two table types', () => {
    const typed = [
      { ...makeNode('dim_a'), data: { ...makeNode('dim_a').data, modelRole: 'conformed-dim' as const } },
      { ...makeNode('fct_b'), data: { ...makeNode('fct_b').data, modelRole: 'transaction-fact' as const } },
    ];
    render(<Toolbar {...defaultProps} nodes={typed} />);
    openOptionsPanel();
    fireEvent.click(screen.getByRole('button', { name: 'None' }));
    expect(screen.queryByText(/no table types to group by/)).toBeNull();
  });

  it('a re-applied layout that moved no table says so instead of looking like it never ran', async () => {
    mockRunElkLayout.mockImplementationOnce(async (_nodes, _edges, _options, _strategy, hooks) => {
      hooks?.onOutcome?.({ step: 'default', grouping: 'none', bands: 'off' });
      return { model_a: { x: 0, y: 0 } };
    });
    mockStoreState.setToastMessage.mockClear();
    render(<Toolbar {...defaultProps} />);

    await act(async () => {
      fireEvent.click(layoutButton());
    });

    expect(mockStoreState.setToastMessage).toHaveBeenCalledWith(
      'Layout re-applied (grouping: None); nothing moved. These tables have no table types to group by, so Table type and None arrange them the same way.',
    );
  });

  it('a re-applied layout that moved a table shows no notice', async () => {
    mockRunElkLayout.mockImplementationOnce(async (_nodes, _edges, _options, _strategy, hooks) => {
      hooks?.onOutcome?.({ step: 'default', grouping: 'none', bands: 'off' });
      return { model_a: { x: 40, y: 0 } };
    });
    mockStoreState.setToastMessage.mockClear();
    render(<Toolbar {...defaultProps} />);

    await act(async () => {
      fireEvent.click(layoutButton());
    });

    expect(mockStoreState.setToastMessage).not.toHaveBeenCalled();
  });
});

const dbtButton = () => screen.queryByRole('button', { name: 'dbt' });
const items = () => screen.getAllByRole('menuitem').map((b) => b.textContent?.trim());
const pickItem = (name: string | RegExp) => fireEvent.click(screen.getByRole('menuitem', { name }));

describe('logical-only mode (no dbt project)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStoreState.logicalOnly = false;
  });

  afterEach(() => {
    mockStoreState.logicalOnly = false;
  });

  it('shows the stage tabs and the dbt menu in a dbt project', () => {
    render(<Toolbar {...defaultProps} />);
    expect(screen.getByTestId('stage-tabs')).toBeTruthy();
    expect(dbtButton()).toBeTruthy();
  });

  it('hides both without one, and names dbt nowhere', () => {
    mockStoreState.logicalOnly = true;
    render(<Toolbar {...defaultProps} />);
    expect(screen.queryByTestId('stage-tabs')).toBeNull();
    expect(dbtButton()).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/dbt|Compar/);
    expect(mockPostMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /add table or relationship/i })).toBeTruthy();
    expect(layoutButton()).toBeTruthy();
  });
});

describe('the dbt menu', () => {
  const selectedNode = (id: string): TableFlowNode => ({ ...makeNode(id), selected: true });

  beforeEach(() => {
    vi.clearAllMocks();
    mockStoreState.setDiscrepancyVisible = vi.fn();
    mockStoreState.setDiscrepancyCompareStage = vi.fn();
  });

  afterEach(() => {
    mockStoreState.domain = mockSubjectArea;
    mockStoreState.discrepancyVisible = false;
    mockStoreState.setDiscrepancyVisible = noop;
    mockStoreState.setDiscrepancyCompareStage = noop;
  });

  it('compares, refreshes and copies a command for the whole diagram (#378)', () => {
    render(<Toolbar nodes={[makeNode('dim_a'), makeNode('fct_b')]} edges={[]} />);
    fireEvent.click(dbtButton()!);
    expect(items()).toEqual(['Compare with dbt', 'Refresh dbt data', 'Copy dbt build', 'Copy dbt run', 'Copy dbt test']);
    expect(screen.getByText('Copy a command for the 2 tables here')).toBeTruthy();
    pickItem('Copy dbt run');
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'copyDbtCommand', payload: { verb: 'run' } });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('copies for the selected tables only', () => {
    render(<Toolbar nodes={[selectedNode('dim_a'), makeNode('fct_b'), selectedNode('fct_c')]} edges={[]} />);
    fireEvent.click(dbtButton()!);
    expect(screen.getByText('Copy a command for the 2 selected tables')).toBeTruthy();
    pickItem('Copy dbt build');
    expect(mockPostMessage).toHaveBeenCalledWith({ type: 'copyDbtCommand', payload: { verb: 'build', tables: ['dim_a', 'fct_c'] } });
  });

  it('Refresh dbt data asks the host once', () => {
    render(<Toolbar {...defaultProps} />);
    fireEvent.click(dbtButton()!);
    pickItem('Refresh dbt data');
    expect(mockPostMessage.mock.calls).toEqual([[{ type: 'refreshManifest' }]]);
    fireEvent.click(dbtButton()!);
    expect((screen.getByRole('menuitem', { name: 'Refresh dbt data' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('on the physical tab it opens the design first, and the comparison starts there', () => {
    mockStoreState.domain = { ...mockSubjectArea, stage: 'physical' as const, readOnly: true };
    const setComparePending = vi.fn();
    mockStoreState.setComparePending = setComparePending;
    render(<Toolbar {...defaultProps} />);
    fireEvent.click(dbtButton()!);
    pickItem('Compare with design');
    expect(mockPostMessage.mock.calls).toEqual([[{ type: 'switchStage', payload: { stage: 'logical', requestId: expect.any(Number) } }]]);
    expect(setComparePending).toHaveBeenCalledWith(true);
    expect(mockStoreState.setDiscrepancyVisible).not.toHaveBeenCalled();
    mockStoreState.setComparePending = noop;
  });

  it('a comparison that is on is named beside the tabs, and stops from there or from the menu', () => {
    render(<Toolbar {...defaultProps} />);
    expect(screen.queryByText('Comparing with dbt')).toBeNull();
    cleanup();

    mockStoreState.discrepancyVisible = true;
    render(<Toolbar {...defaultProps} />);
    const stop = { type: 'toggleDiscrepancy', payload: { enabled: false } };
    fireEvent.click(screen.getByRole('button', { name: 'Comparing with dbt. Stop comparing' }));
    expect(mockPostMessage.mock.calls).toEqual([[stop]]);
    expect(mockStoreState.setDiscrepancyVisible).toHaveBeenCalledWith(false);

    fireEvent.click(dbtButton()!);
    pickItem('Stop comparing');
    expect(mockPostMessage).toHaveBeenCalledTimes(2);
    expect(mockPostMessage).toHaveBeenLastCalledWith(stop);
    expect(compareWording('physical').comparing).toBe('Comparing with dbt');
  });
});

describe('the View menu', () => {
  const viewButton = () => screen.getByRole('button', { name: 'View' });

  afterEach(() => {
    mockStoreState.domain = mockSubjectArea;
    delete mockStoreState.tableDetail;
    delete mockStoreState.canvasMode;
    delete mockStoreState.setCanvasMode;
  });

  it('holds every view preference, and its hover text says what is on', () => {
    mockStoreState.tableDetail = 'keys';
    render(<Toolbar {...defaultProps} />);
    expect(viewButton().getAttribute('title')).toBe('How the diagram is drawn. Columns: Keys. Under each name: Grain.');
    expect(screen.queryByRole('radiogroup')).toBeNull();
    fireEvent.click(viewButton());
    expect(screen.getByRole('dialog', { name: 'View' })).toBeTruthy();
    expect(screen.getAllByRole('radiogroup').map((g) => g.getAttribute('aria-label')))
      .toEqual(['Columns', 'Relationship lines', 'Dragging the canvas']);
    expect(screen.getByRole('combobox', { name: 'Under each name' })).toBeTruthy();
  });

  it('chooses what a drag does, and stays open', () => {
    const setCanvasMode = vi.fn();
    mockStoreState.canvasMode = 'pan';
    mockStoreState.setCanvasMode = setCanvasMode;
    render(<Toolbar {...defaultProps} />);
    fireEvent.click(viewButton());
    expect(screen.getByRole('radio', { name: 'Moves it' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('radio', { name: 'Selects tables' }));
    expect(setCanvasMode).toHaveBeenCalledWith('select');
    expect(screen.getByRole('dialog', { name: 'View' })).toBeTruthy();
  });

  it('is there on a read-only diagram too, without the drag choice', () => {
    mockStoreState.domain = { ...mockSubjectArea, stage: 'physical' as const, readOnly: true };
    render(<Toolbar {...defaultProps} />);
    fireEvent.click(viewButton());
    expect(screen.getByRole('radiogroup', { name: 'Columns' })).toBeTruthy();
    expect(screen.queryByRole('radiogroup', { name: 'Dragging the canvas' })).toBeNull();
  });
});

describe('the "…" menu', () => {
  const trigger = () => screen.getByRole('button', { name: 'More actions' });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('exports, opens the file and sends feedback', () => {
    render(<Toolbar {...defaultProps} />);
    fireEvent.click(trigger());
    expect(items()).toEqual(['Export as Mermaid or DBML…', 'Open file', 'Send feedback']);
    pickItem(/^Export/);
    expect(mockPostMessage.mock.calls).toEqual([[{ type: 'exportDiagram' }]]);
    expect(screen.queryByRole('menu')).toBeNull();

    fireEvent.click(trigger());
    pickItem('Open file');
    expect(mockPostMessage).toHaveBeenLastCalledWith({ type: 'viewFile' });

    fireEvent.click(trigger());
    pickItem('Send feedback');
    expect(mockStoreState.setFeedbackDialogOpen).toHaveBeenCalledWith(true);
  });

  it('on the physical stage Export says it exports the logical design', () => {
    mockStoreState.domain = { ...mockSubjectArea, stage: 'physical' as const, readOnly: true };
    try {
      render(<Toolbar {...defaultProps} />);
      fireEvent.click(trigger());
      expect(screen.getByRole('menuitem', { name: /^Export/ }).getAttribute('title')).toMatch(/logical design/);
    } finally {
      mockStoreState.domain = mockSubjectArea;
    }
  });
});

describe('every menu', () => {
  const openers = ['Layout settings', 'View', 'dbt', 'Add table or relationship', 'More actions'];
  const opener = (name: string) => screen.getByRole('button', { name });

  it('closes on a press outside, and on Escape with the focus back on its button', () => {
    const onCanvasKey = vi.fn();
    document.addEventListener('keydown', onCanvasKey);
    render(<Toolbar {...defaultProps} />);
    for (const name of openers) {
      fireEvent.click(opener(name));
      expect(opener(name).getAttribute('aria-expanded'), name).toBe('true');
      fireEvent.mouseDown(document.body);
      expect(opener(name).getAttribute('aria-expanded'), name).toBe('false');

      opener(name).focus();
      fireEvent.click(opener(name));
      fireEvent.keyDown(opener(name), { key: 'Escape' });
      expect(opener(name).getAttribute('aria-expanded'), name).toBe('false');
      expect(document.activeElement, name).toBe(opener(name));
    }
    // Escape stops at the menu: the canvas would clear the selection behind it.
    expect(onCanvasKey).not.toHaveBeenCalled();
    document.removeEventListener('keydown', onCanvasKey);
  });

  it('is moved sideways only when it would leave the editor', () => {
    expect(menuShift(300, 612, 1200)).toBe(0);
    expect(menuShift(235, 547, 412)).toBe(-143);
    // Wider than the editor: its left edge stays in sight.
    expect(menuShift(20, 420, 300)).toBe(-12);
    expect(menuShift(-30, 180, 900)).toBe(38);
  });
});

describe('+ Add → New Relationship', () => {
  const openAddMenu = () => fireEvent.click(screen.getByRole('button', { name: /add table or relationship/i }));
  const newRelationship = () => screen.getByRole('menuitem', { name: 'New Relationship…' }) as HTMLButtonElement;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    mockStoreState.domain = mockSubjectArea;
    mockStoreState.setNewFkDialogOpen = noop;
  });

  it('opens the dialog on a diagram with tables', () => {
    const setNewFkDialogOpen = vi.fn();
    mockStoreState.setNewFkDialogOpen = setNewFkDialogOpen;
    render(<Toolbar {...defaultProps} />);
    openAddMenu();
    expect(newRelationship().disabled).toBe(false);
    expect(newRelationship().getAttribute('title')).toBeNull();
    fireEvent.click(newRelationship());
    expect(setNewFkDialogOpen).toHaveBeenCalledWith(true);
  });

  it('is disabled, saying why, on a diagram with no tables', () => {
    const setNewFkDialogOpen = vi.fn();
    mockStoreState.setNewFkDialogOpen = setNewFkDialogOpen;
    mockStoreState.domain = { ...mockSubjectArea, models: [] };
    render(<Toolbar {...defaultProps} nodes={[]} />);
    openAddMenu();
    expect(newRelationship().disabled).toBe(true);
    expect(newRelationship().getAttribute('title')).toBe(NO_TABLES_FOR_RELATIONSHIP);
    expect(NO_TABLES_FOR_RELATIONSHIP).toMatch(/diagram/);
    expect(NO_TABLES_FOR_RELATIONSHIP).not.toMatch(/\b(models?|domains?|subject areas?)\b/i);
    fireEvent.click(newRelationship());
    expect(setNewFkDialogOpen).not.toHaveBeenCalled();
  });
});

describe('plain labels', () => {
  afterEach(() => {
    mockStoreState.domain = mockSubjectArea;
  });

  it('+ Add offers New Table and Add Existing Tables', () => {
    render(<Toolbar {...defaultProps} />);
    fireEvent.click(screen.getByRole('button', { name: /add table or relationship/i }));
    expect(screen.getByRole('menuitem', { name: 'New Table' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Add Existing Tables…' })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /Design Table/ })).toBeNull();
  });

  it('the layout row counts columns for a left-to-right flow and rows for top-to-bottom', () => {
    expect(layerBoundWording('RIGHT')).toEqual({ label: 'Max per column', unit: 'per column', hint: 'lower = wider layout, higher = taller layout' });
    expect(layerBoundWording('DOWN')).toEqual({ label: 'Max per row', unit: 'per row', hint: 'lower = taller layout, higher = wider layout' });
    render(<Toolbar {...defaultProps} />);
    openOptionsPanel();
    expect(screen.getByText('Max per column')).toBeTruthy();
    expect(screen.getByText(/^auto — \d+ per column for 1 tables$/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '↓' }));
    expect(screen.getByText('Max per row')).toBeTruthy();
    expect(screen.queryByText('Max per layer')).toBeNull();
  });
});
