/**
 * useStatePersistence — persists webview UI state to VS Code's webview state API.
 *
 * Subscribes to relevant Zustand store slices (selectedNode, viewport,
 * detailPanelOpen, expandedNodes, allExpanded, tableDetail, columnFilter, canvasMode, whether a
 * comparison is open and the drag-to-relate tip's dismissal) and debounces writes to
 * vscode.setState(). On mount, restores state from vscode.getState() if
 * available. Pending writes are flushed immediately when the webview is
 * hidden so a tab switch never loses the last 300 ms of changes.
 *
 * Returns:
 * - shouldSkipFitView: true if viewport was restored (skip React Flow's fitView)
 * - invalidSelectedNode: name of restored node that no longer exists (for toast)
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { Viewport } from '@xyflow/react';

import { useVsCodeApi } from './useVsCodeApi';
import { isTableDetail, normaliseColumnFilter, type ColumnFilter, type TableDetail } from '@erd-studio/renderer/editor';

import { useEditorStore } from '../store/editorStore';
import type { Stage } from '../../src/types/semantic';
import type { WebviewMessage } from './useMessageBus';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PersistedState {
  selectedNode: string | null;
  viewport: Viewport;
  detailPanelOpen: boolean;
  /** The tables opened on their own (before the detail levels: every expanded table). */
  expandedNodes: string[];
  allExpanded: boolean;
  /**
   * The diagram's table detail level. Optional: a blob written before the
   * levels has only the two fields above, read as `all` when `allExpanded`
   * and as `keys` (with `expandedNodes` still opened) otherwise.
   */
  tableDetail?: TableDetail;
  /**
   * Which columns the `keys` level shows. Optional: absent (every blob from
   * before the filter) is the three key kinds. Read back through
   * `normaliseColumnFilter`, so anything else found here is the default too.
   */
  columnFilter?: ColumnFilter;
  /** Canvas interaction mode (pan / select). Optional for pre-existing state blobs. */
  canvasMode?: 'pan' | 'select';
  /** Whether the cross-stage discrepancy overlay was on. */
  discrepancyVisible?: boolean;
  /** The stage the overlay compared against (needed to re-request the report). */
  discrepancyCompareStage?: Stage | null;
  /** The drag-to-relate tip was closed; it stays closed in this webview. */
  dragHintDismissed?: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Debounce delay in milliseconds (300ms after last change). */
const DEBOUNCE_DELAY_MS = 300;

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useStatePersistence(): {
  shouldSkipFitView: boolean;
  invalidSelectedNode: string | null;
  persistedViewport: Viewport | null;
} {
  const vscode = useVsCodeApi();

  // Zustand selectors
  const selectedNode = useEditorStore((s) => s.selectedNode);
  const viewport = useEditorStore((s) => s.viewport);
  const detailPanelOpen = useEditorStore((s) => s.detailPanelOpen);
  const domain = useEditorStore((s) => s.domain);
  const expandedNodes = useEditorStore((s) => s.expandedNodes);
  const allExpanded = useEditorStore((s) => s.allExpanded);
  const tableDetail = useEditorStore((s) => s.tableDetail ?? null);
  const columnFilter = useEditorStore((s) => s.columnFilter ?? null);
  const canvasMode = useEditorStore((s) => s.canvasMode);
  const discrepancyVisible = useEditorStore((s) => s.discrepancyVisible);
  const discrepancyCompareStage = useEditorStore((s) => s.discrepancyCompareStage);
  const dragHintDismissed = useEditorStore((s) => s.dragHintDismissed);

  // Zustand actions for restoration
  const selectNode = useEditorStore((s) => s.selectNode);
  const setViewport = useEditorStore((s) => s.setViewport);
  const setDetailPanelOpen = useEditorStore((s) => s.setDetailPanelOpen);
  const setExpandedNodes = useEditorStore((s) => s.setExpandedNodes);
  const setTableDetail = useEditorStore((s) => s.setTableDetail);
  const setColumnFilter = useEditorStore((s) => s.setColumnFilter);
  const setCanvasMode = useEditorStore((s) => s.setCanvasMode);
  const setDiscrepancyVisible = useEditorStore((s) => s.setDiscrepancyVisible);
  const setDiscrepancyCompareStage = useEditorStore((s) => s.setDiscrepancyCompareStage);
  const setDragHintDismissed = useEditorStore((s) => s.setDragHintDismissed);

  // Check synchronously on mount if we have a persisted viewport (for fitView skip)
  const [initialState] = useState(() => {
    const restored = vscode.getState() as PersistedState | null | undefined;
    return {
      shouldSkipFitView: restored?.viewport !== undefined,
      persistedViewport: restored?.viewport ?? null,
    };
  });
  const { shouldSkipFitView, persistedViewport } = initialState;

  // Track invalid selected node for toast notification
  const [invalidSelectedNode, setInvalidSelectedNode] = useState<string | null>(
    null,
  );

  // Debounce timeout
  const timeoutRef = useRef<number | null>(null);

  // Restoration flag (only restore once on mount)
  const hasRestoredRef = useRef(false);

  // Track if persistence is enabled (disabled until first domain load)
  const persistenceEnabledRef = useRef(false);

  // Refs to avoid stale closures in timeout callback
  const selectedNodeRef = useRef(selectedNode);
  const viewportRef = useRef(viewport);
  const detailPanelOpenRef = useRef(detailPanelOpen);
  const expandedNodesRef = useRef(expandedNodes);
  const allExpandedRef = useRef(allExpanded);
  const tableDetailRef = useRef(tableDetail);
  const columnFilterRef = useRef(columnFilter);
  const canvasModeRef = useRef(canvasMode);
  const discrepancyVisibleRef = useRef(discrepancyVisible);
  const discrepancyCompareStageRef = useRef(discrepancyCompareStage);
  const dragHintDismissedRef = useRef(dragHintDismissed);

  // Keep refs in sync with state (single effect for efficiency)
  useEffect(() => {
    selectedNodeRef.current = selectedNode;
    viewportRef.current = viewport;
    detailPanelOpenRef.current = detailPanelOpen;
    expandedNodesRef.current = expandedNodes;
    allExpandedRef.current = allExpanded;
    tableDetailRef.current = tableDetail;
    columnFilterRef.current = columnFilter;
    canvasModeRef.current = canvasMode;
    discrepancyVisibleRef.current = discrepancyVisible;
    discrepancyCompareStageRef.current = discrepancyCompareStage;
    dragHintDismissedRef.current = dragHintDismissed;
  }, [
    selectedNode, viewport, detailPanelOpen, expandedNodes, allExpanded, tableDetail, columnFilter,
    canvasMode, discrepancyVisible, discrepancyCompareStage, dragHintDismissed,
  ]);

  // Helper to build and write persisted state (avoids duplication)
  const persistState = useCallback(() => {
    const state: PersistedState = {
      selectedNode: selectedNodeRef.current,
      viewport: viewportRef.current,
      detailPanelOpen: detailPanelOpenRef.current,
      expandedNodes: [...expandedNodesRef.current],
      allExpanded: allExpandedRef.current,
      ...(tableDetailRef.current ? { tableDetail: tableDetailRef.current } : {}),
      ...(columnFilterRef.current ? { columnFilter: columnFilterRef.current } : {}),
      canvasMode: canvasModeRef.current,
      discrepancyVisible: discrepancyVisibleRef.current,
      discrepancyCompareStage: discrepancyCompareStageRef.current,
      ...(dragHintDismissedRef.current ? { dragHintDismissed: true } : {}),
    };
    vscode.setState(state);
  }, [vscode]);

  // ---------------------------------------------------------------------------
  // Restore state on mount (once domain is loaded)
  // ---------------------------------------------------------------------------

  useEffect(() => {
    if (!domain || hasRestoredRef.current) {
      return;
    }

    hasRestoredRef.current = true;
    // Enable persistence before applying restored state to avoid race condition
    persistenceEnabledRef.current = true;

    const restored = vscode.getState() as PersistedState | null | undefined;
    if (!restored) {
      return;
    }

    // Restore detail panel state
    if (restored.detailPanelOpen !== undefined) {
      setDetailPanelOpen(restored.detailPanelOpen);
    }

    // Restore viewport (shouldSkipFitView was already set synchronously on mount)
    if (restored.viewport) {
      setViewport(restored.viewport);
    }

    // Restore selected node (if it still exists)
    if (restored.selectedNode) {
      const nodeExists = domain.models.some(
        (m) => m.name === restored.selectedNode,
      );

      if (nodeExists) {
        selectNode(restored.selectedNode);
      } else {
        // Node no longer exists — clear selection and flag for toast
        selectNode(null);
        setDetailPanelOpen(false);
        setInvalidSelectedNode(restored.selectedNode);
      }
    }

    // Restore column expansion state
    // Restore the table detail level and the tables opened on their own. A
    // blob from before the levels had only the expansion state: "all
    // expanded" is the `all` level, anything else `keys` with the tables the
    // reader had expanded still opened.
    if (restored.expandedNodes !== undefined || isTableDetail(restored.tableDetail)) {
      const level: TableDetail = isTableDetail(restored.tableDetail)
        ? restored.tableDetail
        : restored.allExpanded ? 'all' : 'keys';
      const opened = Array.isArray(restored.expandedNodes) ? restored.expandedNodes : [];
      setTableDetail(level);
      setExpandedNodes(level === 'all' ? [] : opened, level === 'all');
    }

    // Restore which columns the `keys` level shows. Whatever is in the blob
    // (nothing, from before the filter; or not a filter at all) is read as
    // the default rather than trusted.
    setColumnFilter(normaliseColumnFilter(restored.columnFilter));

    // Restore canvas interaction mode
    if (restored.canvasMode === 'pan' || restored.canvasMode === 'select') {
      setCanvasMode(restored.canvasMode);
    }

    // The drag-to-relate tip, once closed, stays closed in this webview.
    if (restored.dragHintDismissed === true) {
      setDragHintDismissed(true);
    }

    // Open the comparison again. The report itself is not persisted (it can be
    // large and goes stale): the host re-runs the comparison and posts
    // `discrepancyReport`. Only one made from the design: an older blob can
    // hold one made from the Physical tab, which there no longer is. Not
    // without a dbt project: there is nothing to compare against.
    if (
      restored.discrepancyVisible && restored.discrepancyCompareStage === 'physical' && domain.stage === 'logical' &&
      !useEditorStore.getState().logicalOnly
    ) {
      const compareAgainst = restored.discrepancyCompareStage;
      setDiscrepancyCompareStage(compareAgainst);
      setDiscrepancyVisible(true);

      const message: WebviewMessage = {
        type: 'toggleDiscrepancy',
        payload: { enabled: true, compareAgainst },
      };
      vscode.postMessage(message);
    }
  }, [
    domain, vscode, setDetailPanelOpen, setViewport, selectNode, setExpandedNodes, setTableDetail, setColumnFilter,
    setCanvasMode, setDiscrepancyVisible, setDiscrepancyCompareStage, setDragHintDismissed,
  ]);

  // ---------------------------------------------------------------------------
  // Persist state changes (debounced)
  // ---------------------------------------------------------------------------

  useEffect(() => {
    // Skip persistence until first domain load and restoration complete
    if (!persistenceEnabledRef.current) {
      return;
    }

    // Clear existing timeout
    if (timeoutRef.current !== null) {
      clearTimeout(timeoutRef.current);
    }

    // Schedule debounced write
    timeoutRef.current = window.setTimeout(() => {
      persistState();
      timeoutRef.current = null;
    }, DEBOUNCE_DELAY_MS);

    // Cleanup: flush on unmount
    return () => {
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        persistState();
      }
    };
  }, [
    selectedNode, viewport, detailPanelOpen, expandedNodes, allExpanded, tableDetail, columnFilter,
    canvasMode, discrepancyVisible, discrepancyCompareStage, dragHintDismissed, persistState,
  ]);

  // Flush a pending debounced write the moment the webview is hidden — the
  // iframe may be torn down (or frozen) before the 300 ms timer fires.
  useEffect(() => {
    const flush = () => {
      if (!persistenceEnabledRef.current) return;
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
        persistState();
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('pagehide', flush);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pagehide', flush);
    };
  }, [persistState]);

  return { shouldSkipFitView, invalidSelectedNode, persistedViewport };
}
