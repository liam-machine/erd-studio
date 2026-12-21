/**
 * Clicking a table opens the detail panel over the right of the canvas,
 * which can cover the very table that was clicked. The returned function,
 * called on a table click, then slides the canvas just far enough to clear
 * it (`uncoverFromDetailPanel`).
 *
 * It waits {@link UNCOVER_DELAY_MS} after the last click, so a double-click
 * (rename in place) lands on a table that has not moved, and gives up when
 * the user has moved on: another selection, the panel closed, the table
 * being dragged, or the view panned or zoomed since.
 */
import { useCallback, useEffect, useRef } from 'react';
import { useReactFlow } from '@xyflow/react';

import { useEditorStore } from '../store/editorStore';
import { uncoverFromDetailPanel, type GentleFlow } from '../lib/gentleReveal';

/** Longer than a double-click's usual gap. */
export const UNCOVER_DELAY_MS = 300;

export function useUncoverClickedTable(): (nodeId: string) => void {
  const flow = useReactFlow();
  const flowRef = useRef(flow);
  flowRef.current = flow;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  return useCallback((nodeId: string) => {
    clearTimeout(timer.current);
    const before = flowRef.current.getViewport();
    timer.current = setTimeout(() => {
      const s = useEditorStore.getState();
      if (s.selectedNode !== nodeId || !s.detailPanelOpen) return;
      if (s.nodes.some((n) => n.id === nodeId && n.dragging)) return;
      const now = flowRef.current.getViewport();
      if (now.x !== before.x || now.y !== before.y || now.zoom !== before.zoom) return;
      uncoverFromDetailPanel(flowRef.current as unknown as GentleFlow, nodeId);
    }, UNCOVER_DELAY_MS);
  }, []);
}
