/**
 * Zustand store for the canvas: the state the shared canvas components
 * (model and annotation nodes, FK edges, detail panel, legend) read and write.
 *
 * The store is provided through React context rather than imported as a
 * module singleton, so every canvas instance can have its own:
 *
 *   - `createCanvasStore()` makes a standalone store holding just this slice.
 *   - A host with more state (the VS Code extension) composes its own store
 *     from `createCanvasSlice(set)` and passes it to `CanvasStoreProvider`.
 *
 * Components keep the familiar `useEditorStore((s) => …)` selector call; it
 * reads whichever store the nearest `CanvasStoreProvider` supplies.
 */

import { createContext, createElement, useContext, type ReactNode } from 'react';
import { createStore, useStore, type StoreApi } from 'zustand';
import { DEFAULT_TABLE_SUBTITLE, normaliseTableSubtitle } from '@erd-studio/core';
import type { CanvasContext, DisplaySubjectArea, ExistingTablePreview } from '@erd-studio/core';
import type { TableFlowNode, FkFlowEdge, FkEdgeData, AnnotationFlowNode, AnnotationFlowEdge } from '../types/graph';
import { sameFocus, type CanvasFocus } from '../lib/canvasFocus';
import type { RoutedEdge } from '../lib/edgeRouting/types';
import { DEFAULT_LINE_STYLE, type LineStyle } from '../lib/edgeRouting/lineStyle';
import { normaliseColumnFilter, sameColumnFilter, type ColumnFilter, type TableDetail } from '../lib/tableDetail';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Context menu state for edge right-click. */
export interface EdgeContextMenu {
  type: 'edge';
  x: number;
  y: number;
  data: FkEdgeData;
}

/** Context menu state for node right-click. */
export interface NodeContextMenu {
  type: 'node';
  x: number;
  y: number;
  modelName: string;
}

/** Context menu state for annotation right-click. */
export interface AnnotationContextMenu {
  type: 'annotation';
  x: number;
  y: number;
  annotationId: string;
}

/** Context menu state for a right-click on the empty canvas (editing hosts). */
export interface CanvasContextMenu {
  type: 'canvas';
  x: number;
  y: number;
}

/** Union of context menu states. */
export type ContextMenuState = EdgeContextMenu | NodeContextMenu | AnnotationContextMenu | CanvasContextMenu | null;

/** Something the detail panel is asked to do as it opens: edit the table's name, or show its columns. */
export type PanelRequest = 'rename' | 'columns';

/** Active drag line state for creating relationships via column drag. */
export interface DragLineState {
  sourceModelName: string;
  sourceColumnName: string;
  sourceX: number;
  sourceY: number;
  currentX: number;
  currentY: number;
}

/** Active drag line state for linking an annotation to a model via drag. */
export interface AnnotationLinkDragState {
  annotationId: string;
  sourceX: number;
  sourceY: number;
  currentX: number;
  currentY: number;
}

export interface CanvasState {
  /** Current search query for filtering/highlighting nodes. */
  searchQuery: string;
  /** Name of the currently selected model node, or null. */
  selectedNode: string | null;
  /** IDs of currently selected edges. */
  selectedEdges: string[];
  /** Edge ID selected for dimming (highlights endpoints, dims everything else). */
  selectedEdge: string | null;
  /** Whether the detail panel is open. */
  detailPanelOpen: boolean;
  /**
   * @deprecated Never read: removing a table no longer asks first (the host
   * offers Undo). Kept so a host that builds its own state still compiles.
   */
  pendingDeleteConfirmation: boolean;
  /**
   * What the detail panel is to do for the selected table once it is open
   * (the canvas menu's Rename… and Edit Columns); the panel clears it.
   * Optional, so a host that hand-builds `CanvasState` need not add it.
   */
  panelRequest?: PanelRequest | null;
  /** The loaded domain data from the extension host (already reconciled with manifest). */
  domain: DisplaySubjectArea | null;
  /** React Flow nodes (local state for selection/drag). */
  nodes: (TableFlowNode | AnnotationFlowNode)[];
  /** React Flow edges. */
  edges: (FkFlowEdge | AnnotationFlowEdge)[];
  /** Annotation currently being edited (auto-focus textarea), or null. */
  editingAnnotationId: string | null;
  /** Models available to add from logical-models/ and manifest. */
  existingModels: ExistingTablePreview[];
  /** Context menu state (position and target), or null if closed. */
  contextMenu: ContextMenuState;
  /** Whether the legend panel is visible. */
  legendOpen: boolean;
  /** Active drag line state for creating relationships via column drag. */
  dragLineState: DragLineState | null;
  /** Active drag line state for linking an annotation to a model via drag. */
  annotationLinkDrag: AnnotationLinkDragState | null;
  /** Set of "modelName:columnName" keys for columns involved in selected edges. */
  highlightedColumns: Set<string>;
  /**
   * Set of model IDs with columns expanded. At a table detail level these are
   * the tables opened on their own (the per-table override).
   */
  expandedNodes: Set<string>;
  /**
   * Whether columns are in global "all expanded" mode. At a table detail
   * level it only mirrors `tableDetail === 'all'`.
   */
  allExpanded: boolean;
  /**
   * How much of every table the diagram draws: `name`, `keys` or `all`
   * (`lib/tableDetail.ts`). A reader's view preference, never written to a
   * file or posted. Null or absent: no level, so tables draw as they did
   * before the levels existed (the first few columns until expanded) — what
   * an `ErdCanvas` without the `tableDetail` prop shows. Optional, so a host
   * that hand-builds `CanvasState` need not add it.
   */
  tableDetail?: TableDetail | null;
  /**
   * Which columns the `keys` level shows (`ColumnFilter` in
   * `lib/tableDetail.ts`): any of primary / foreign / natural keys and a
   * name pattern. Null or absent: the three key kinds, as before the filter
   * existed. Kept normalised, one object per value. A view preference, never
   * written to a file or posted.
   */
  columnFilter?: ColumnFilter | null;
  /** Selected column names in the DetailPanel (scoped to current model). */
  selectedColumns: string[];
  /** Anchor column for Shift+click range selection. */
  lastSelectedColumn: string | null;
  /** Column currently in edit mode (name field), or null. */
  editingColumn: string | null;
  /** Currently selected annotation ID, or null. */
  selectedAnnotation: string | null;
  /**
   * Hover preview focus: the table the pointer rests on, its related tables
   * and lines (`useHoverFocus`). Ephemeral UI state: never persisted, never
   * posted to the host, never written to a file.
   */
  hoverFocus: CanvasFocus | null;
  /**
   * What carries the moving relationship arrows: `hoverFocus`, else the
   * focus of the clicked table or line. Ephemeral, like `hoverFocus`.
   */
  flowFocus: CanvasFocus | null;
  /**
   * The project has no dbt project, so there is one stage only: the canvas
   * drops the stage colours (`editor-canvas--neutral`) and the legend its
   * Physical, ghost and comparison entries. Default false, today's look. The
   * extension's store sets it from the host's `logicalOnly` flag; ErdCanvas
   * from its `logicalOnly` prop.
   */
  logicalOnly: boolean;
  /**
   * What the editing host knows beyond the diagram (`CanvasContext`): each
   * table's file, its relationships to tables not on the diagram, who reviews
   * it. Logical stage only. Null by default and in the viewer, which never
   * gets one: then the detail panel has no File line or "Not on this
   * diagram" list and no node shows a "+n" chip.
   */
  canvasContext: CanvasContext | null;
  /**
   * How FK lines are drawn (`curved` or `hops`), a reader's view preference.
   * The extension's store sets it from the host's `lineStyle` message (the
   * `erdStudio.canvas.lineStyle` setting); ErdCanvas from its `lineStyle` prop.
   */
  lineStyle: LineStyle;
  /**
   * What the one line under each table's name shows: `field:<key>`,
   * `description` or `none` (core's `tableSubtitle.ts`). A reader's view
   * preference: the extension's store sets it from the host's
   * `tableSubtitle` message (the `erdStudio.canvas.tableSubtitle` setting);
   * ErdCanvas from its `tableSubtitle` prop. Optional, so a host that builds
   * its own state need not set it: absent is the grain.
   */
  tableSubtitle?: string;
  /**
   * The routed FK lines by edge id, from `EdgeRouter`'s last pass. Null (or
   * a line missing from it) means `FkEdge` draws its smooth-step fallback.
   */
  edgeRoutes: Map<string, RoutedEdge> | null;
  /**
   * Where the host serves the line-routing worker file
   * (`@erd-studio/renderer/edge-routing-worker.js`), for a page whose CSP
   * refuses a blob worker. Read once, when the canvas starts its router.
   * Absent or null: the worker starts from the inlined code, as before.
   * Optional, so a host that hand-builds `CanvasState` need not add it.
   */
  routingWorkerUrl?: string | null;
}

export interface CanvasActions {
  setSearchQuery: (query: string) => void;
  selectNode: (nodeName: string | null) => void;
  setSelectedEdges: (edgeIds: string[]) => void;
  setSelectedEdge: (edgeId: string | null) => void;
  setDetailPanelOpen: (open: boolean) => void;
  /** Select a table, open its detail panel and have it start `request`. */
  openPanelFor: (nodeName: string, request: PanelRequest) => void;
  /** @deprecated See `CanvasState.pendingDeleteConfirmation`. */
  setPendingDeleteConfirmation: (pending: boolean) => void;
  setDomain: (domain: DisplaySubjectArea) => void;
  setNodes: (nodes: (TableFlowNode | AnnotationFlowNode)[]) => void;
  setEdges: (edges: (FkFlowEdge | AnnotationFlowEdge)[]) => void;
  /** Set the annotation currently being edited (auto-focus). */
  setEditingAnnotationId: (id: string | null) => void;
  setExistingModels: (models: ExistingTablePreview[]) => void;
  /** Open context menu for an edge at the given position. */
  openEdgeContextMenu: (x: number, y: number, data: FkEdgeData) => void;
  /** Open the empty canvas's context menu at the given position. */
  openCanvasContextMenu: (x: number, y: number) => void;
  /** Open context menu for a node at the given position. */
  openNodeContextMenu: (x: number, y: number, modelName: string) => void;
  /** Open context menu for an annotation at the given position. */
  openAnnotationContextMenu: (x: number, y: number, annotationId: string) => void;
  /** Close the context menu. */
  closeContextMenu: () => void;
  /** Toggle the legend panel visibility. */
  setLegendOpen: (open: boolean) => void;
  /** Start drag line for column relationship creation. */
  startDragLine: (modelName: string, columnName: string, sourceX: number, sourceY: number) => void;
  /** Update drag line endpoint as mouse moves. */
  updateDragLineMouse: (mouseX: number, mouseY: number) => void;
  /** End drag line (on drop or cancel). */
  endDragLine: () => void;
  /** Start drag line for annotation-to-model linking. */
  startAnnotationLinkDrag: (annotationId: string, sourceX: number, sourceY: number) => void;
  /** Update annotation link drag endpoint. */
  updateAnnotationLinkDrag: (mouseX: number, mouseY: number) => void;
  /** End annotation link drag. */
  endAnnotationLinkDrag: () => void;
  /** Set highlighted columns (for edge click). */
  setHighlightedColumns: (columns: Set<string>) => void;
  /**
   * Expand all listed model IDs (sets allExpanded mode). At a table detail
   * level this is the `all` level.
   */
  expandAll: (modelIds: string[]) => void;
  /** Expand only new model IDs without resetting existing state. */
  expandNew: (modelIds: string[]) => void;
  /** Collapse all models. At a table detail level this is the `keys` level. */
  collapseAll: () => void;
  /** Toggle expand/collapse for a single model. */
  toggleExpansion: (modelId: string) => void;
  /** Restore expansion state from persisted data. */
  setExpandedNodes: (nodes: string[], allExpanded: boolean) => void;
  /**
   * Choose the diagram's table detail level. Every table goes to the level:
   * the tables opened on their own are closed. Null drops the level, with
   * every table collapsed.
   */
  setTableDetail: (tableDetail: TableDetail | null) => void;
  /**
   * Choose which columns the `keys` level shows. Anything that is not a
   * filter, or is the default, becomes null. Changes neither the level nor
   * the tables opened on their own; an equal filter changes nothing.
   */
  setColumnFilter: (columnFilter: ColumnFilter | null) => void;
  /** Select a single column (replaces selection, sets anchor). */
  selectColumn: (name: string) => void;
  /** Toggle a column in/out of the selection (Ctrl+click). */
  toggleColumnSelection: (name: string) => void;
  /** Select a range of columns from anchor to target (Shift+click). */
  selectColumnRange: (name: string, allNames: string[]) => void;
  /** Clear all column selection. */
  clearColumnSelection: () => void;
  /** Set the column currently being edited (F2 / double-click). */
  setEditingColumn: (name: string | null) => void;
  /** Select an annotation (clears model selection). */
  selectAnnotation: (annotationId: string | null) => void;
  /** Set the hover preview focus; a focus equal by value is not written. */
  setHoverFocus: (focus: CanvasFocus | null) => void;
  /** Set the flowing focus; a focus equal by value is not written. */
  setFlowFocus: (focus: CanvasFocus | null) => void;
  /** Store the host's canvas context, or clear it (null). */
  setCanvasContext: (context: CanvasContext | null) => void;
  /** Change how FK lines are drawn. */
  setLineStyle: (lineStyle: LineStyle) => void;
  /** Change what the line under each table's name shows (anything that is not a choice is the grain). */
  setTableSubtitle: (tableSubtitle: string) => void;
  /** Store the router's latest routes (null: every line on the fallback). */
  setEdgeRoutes: (routes: Map<string, RoutedEdge> | null) => void;
}

export type CanvasStore = CanvasState & CanvasActions;
export type CanvasStoreApi = StoreApi<CanvasStore>;
export type CanvasSet = CanvasStoreApi['setState'];

// ---------------------------------------------------------------------------
// Slice
// ---------------------------------------------------------------------------

/**
 * The canvas state defaults and actions. A host that keeps more state spreads
 * this into its own zustand initialiser and adds its fields and actions after
 * it (overriding any action it needs to extend, such as `setDomain`).
 */
export function createCanvasSlice(set: CanvasSet): CanvasStore {
  return {
    // Default state
    searchQuery: '',
    selectedNode: null,
    selectedEdges: [],
    selectedEdge: null,
    detailPanelOpen: false,
    pendingDeleteConfirmation: false,
    domain: null,
    nodes: [],
    edges: [],
    editingAnnotationId: null,
    existingModels: [],
    contextMenu: null,
    legendOpen: false,
    dragLineState: null,
    annotationLinkDrag: null,
    highlightedColumns: new Set<string>(),
    expandedNodes: new Set<string>(),
    allExpanded: false,
    tableDetail: null,
    columnFilter: null,
    selectedColumns: [],
    lastSelectedColumn: null,
    editingColumn: null,
    selectedAnnotation: null,
    hoverFocus: null,
    flowFocus: null,
    logicalOnly: false,
    canvasContext: null,
    lineStyle: DEFAULT_LINE_STYLE,
    tableSubtitle: DEFAULT_TABLE_SUBTITLE,
    edgeRoutes: null,

    // Actions
    setSearchQuery: (query) => set({ searchQuery: query }),
    selectNode: (nodeName) => set({ selectedNode: nodeName, selectedAnnotation: null, selectedColumns: [], lastSelectedColumn: null, editingColumn: null }),
    setSelectedEdges: (edgeIds) => set({ selectedEdges: edgeIds }),
    setSelectedEdge: (edgeId) => set({ selectedEdge: edgeId }),
    setDetailPanelOpen: (open) => set({ detailPanelOpen: open }),
    openPanelFor: (nodeName, request) => set({
      selectedNode: nodeName, detailPanelOpen: true, panelRequest: request,
      selectedAnnotation: null, selectedColumns: [], lastSelectedColumn: null, editingColumn: null,
    }),
    setPendingDeleteConfirmation: (pending) => set({ pendingDeleteConfirmation: pending }),
    // Clear column selection on domain reload
    setDomain: (domain) => set({ domain, selectedColumns: [], lastSelectedColumn: null, editingColumn: null }),
    setNodes: (nodes) => set({ nodes }),
    setEdges: (edges) => set({ edges }),
    setEditingAnnotationId: (id) => set({ editingAnnotationId: id }),
    setExistingModels: (models) => set({ existingModels: models }),
    openEdgeContextMenu: (x, y, data) => set({ contextMenu: { type: 'edge', x, y, data } }),
    openNodeContextMenu: (x, y, modelName) => set({ contextMenu: { type: 'node', x, y, modelName } }),
    openCanvasContextMenu: (x, y) => set({ contextMenu: { type: 'canvas', x, y } }),
    openAnnotationContextMenu: (x, y, annotationId) => set({ contextMenu: { type: 'annotation', x, y, annotationId } }),
    closeContextMenu: () => set({ contextMenu: null }),
    setLegendOpen: (open) => set({ legendOpen: open }),
    startDragLine: (modelName, columnName, sourceX, sourceY) =>
      set({
        dragLineState: {
          sourceModelName: modelName,
          sourceColumnName: columnName,
          sourceX,
          sourceY,
          currentX: sourceX,
          currentY: sourceY,
        },
      }),
    updateDragLineMouse: (mouseX, mouseY) =>
      set((state) =>
        state.dragLineState
          ? {
              dragLineState: {
                ...state.dragLineState,
                currentX: mouseX,
                currentY: mouseY,
              },
            }
          : {},
      ),
    endDragLine: () => set({ dragLineState: null }),
    startAnnotationLinkDrag: (annotationId, sourceX, sourceY) =>
      set({ annotationLinkDrag: { annotationId, sourceX, sourceY, currentX: sourceX, currentY: sourceY } }),
    updateAnnotationLinkDrag: (mouseX, mouseY) =>
      set((state) =>
        state.annotationLinkDrag
          ? { annotationLinkDrag: { ...state.annotationLinkDrag, currentX: mouseX, currentY: mouseY } }
          : {},
      ),
    endAnnotationLinkDrag: () => set({ annotationLinkDrag: null }),
    setHighlightedColumns: (columns) => set({ highlightedColumns: columns }),
    expandAll: (modelIds) =>
      set((state) =>
        state.tableDetail != null
          ? { tableDetail: 'all', expandedNodes: new Set<string>(), allExpanded: true }
          : { expandedNodes: new Set(modelIds), allExpanded: true },
      ),
    expandNew: (modelIds) =>
      set((state) => {
        const next = new Set(state.expandedNodes);
        modelIds.forEach((id) => next.add(id));
        return { expandedNodes: next };
      }),
    collapseAll: () =>
      set((state) => ({
        expandedNodes: new Set<string>(),
        allExpanded: false,
        ...(state.tableDetail != null ? { tableDetail: 'keys' as const } : {}),
      })),
    toggleExpansion: (modelId) =>
      set((state) => {
        const next = new Set(state.expandedNodes);
        if (next.has(modelId)) {
          next.delete(modelId);
        } else {
          next.add(modelId);
        }
        // At a level `allExpanded` mirrors the level, so it is left alone.
        return state.tableDetail != null ? { expandedNodes: next } : { expandedNodes: next, allExpanded: false };
      }),
    setExpandedNodes: (nodes, allExpanded) =>
      set({ expandedNodes: new Set(nodes), allExpanded }),
    setTableDetail: (tableDetail) =>
      set((state) => {
        const current = state.tableDetail ?? null;
        if (current === tableDetail && state.expandedNodes.size === 0) return state;
        return {
          tableDetail,
          expandedNodes: new Set<string>(),
          allExpanded: tableDetail === 'all',
        };
      }),
    setColumnFilter: (columnFilter) =>
      set((state) =>
        sameColumnFilter(state.columnFilter, columnFilter)
          ? state
          : { columnFilter: normaliseColumnFilter(columnFilter) },
      ),

    // Column selection actions
    selectColumn: (name) => set({ selectedColumns: [name], lastSelectedColumn: name, editingColumn: null }),
    toggleColumnSelection: (name) =>
      set((state) => {
        const idx = state.selectedColumns.indexOf(name);
        const next = idx >= 0
          ? state.selectedColumns.filter((n) => n !== name)
          : [...state.selectedColumns, name];
        return { selectedColumns: next, lastSelectedColumn: name, editingColumn: null };
      }),
    selectColumnRange: (name, allNames) =>
      set((state) => {
        const anchor = state.lastSelectedColumn;
        if (!anchor) return { selectedColumns: [name], lastSelectedColumn: name, editingColumn: null };
        const anchorIdx = allNames.indexOf(anchor);
        const targetIdx = allNames.indexOf(name);
        if (anchorIdx < 0 || targetIdx < 0) return { selectedColumns: [name], lastSelectedColumn: name, editingColumn: null };
        const start = Math.min(anchorIdx, targetIdx);
        const end = Math.max(anchorIdx, targetIdx);
        return { selectedColumns: allNames.slice(start, end + 1), editingColumn: null };
      }),
    clearColumnSelection: () => set({ selectedColumns: [], lastSelectedColumn: null, editingColumn: null }),
    setEditingColumn: (name) => set({ editingColumn: name }),

    // Annotation selection actions
    selectAnnotation: (annotationId) => set({
      selectedAnnotation: annotationId,
      selectedNode: null,
      detailPanelOpen: false,
      pendingDeleteConfirmation: false,
      selectedEdge: null,
      selectedEdges: [],
      highlightedColumns: new Set<string>(),
      selectedColumns: [],
      lastSelectedColumn: null,
      editingColumn: null,
    }),

    // Hover focus and relationship flow (ephemeral, see useHoverFocus)
    setHoverFocus: (focus) => set((s) => (sameFocus(s.hoverFocus, focus) ? s : { hoverFocus: focus })),
    setFlowFocus: (focus) => set((s) => (sameFocus(s.flowFocus, focus) ? s : { flowFocus: focus })),

    // Host context (editing hosts only)
    setCanvasContext: (context) => set({ canvasContext: context }),

    // Line routing (EdgeRouter writes the routes; FkEdge and EdgeOverlay read them)
    setLineStyle: (lineStyle) => set((s) => (s.lineStyle === lineStyle ? s : { lineStyle })),
    setTableSubtitle: (value) => set((s) => {
      const tableSubtitle = normaliseTableSubtitle(value);
      return s.tableSubtitle === tableSubtitle ? s : { tableSubtitle };
    }),
    setEdgeRoutes: (routes) => set((s) => (s.edgeRoutes === routes ? s : { edgeRoutes: routes })),
  };
}

/** A standalone store holding just the canvas slice, optionally seeded. */
export function createCanvasStore(initial?: Partial<CanvasState>): CanvasStoreApi {
  return createStore<CanvasStore>()((set) => ({
    ...createCanvasSlice(set),
    ...initial,
  }));
}

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

const CanvasStoreContext = createContext<CanvasStoreApi | null>(null);

/** Supplies the store that canvas components below it read and write. */
export function CanvasStoreProvider({ store, children }: { store: CanvasStoreApi; children: ReactNode }): JSX.Element {
  return createElement(CanvasStoreContext.Provider, { value: store }, children);
}

/** The store supplied by the nearest `CanvasStoreProvider`, for `getState()` in handlers. */
export function useEditorStoreApi(): CanvasStoreApi {
  const store = useContext(CanvasStoreContext);
  if (!store) {
    throw new Error('useEditorStore must be used inside a CanvasStoreProvider (or <ErdCanvas>).');
  }
  return store;
}

/** Select a value from the nearest canvas store; re-renders when it changes. */
export function useEditorStore<T>(selector: (s: CanvasStore) => T): T {
  return useStore(useEditorStoreApi(), selector);
}

const NO_STORE = {
  getState: () => undefined,
  getInitialState: () => undefined,
  subscribe: () => () => {},
};

/**
 * Like `useEditorStore`, but returns `fallback` instead of throwing when no
 * `CanvasStoreProvider` is above. For presentation-only reads in components
 * that are also rendered on their own (an `FkEdge` in a unit test).
 */
export function useEditorStoreOr<T>(selector: (s: CanvasStore) => T, fallback: T): T {
  const store = useContext(CanvasStoreContext);
  return useStore(
    (store ?? NO_STORE) as unknown as CanvasStoreApi,
    store ? selector : () => fallback,
  );
}
