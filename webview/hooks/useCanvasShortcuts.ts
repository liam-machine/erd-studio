/**
 * useCanvasShortcuts — the global keydown handler for the canvas
 * (Escape — dialogs, then column rows, then the two click-away steps of
 * `applyClickAway` —, Delete/Backspace, Ctrl+F, Ctrl+C/V for notes, F2, Shift+L,
 * Shift+?, V/S mode toggle, Alt+1/2 stage switch).
 *
 * The listener is registered ONCE. Every piece of UI state it needs is read
 * from `useEditorStore.getState()` inside the handler, so selection changes,
 * dialog toggles and domain reloads never re-subscribe the window listener
 * (App.tsx used to carry a 35-entry dependency array for this effect).
 *
 * Decision helpers (text-entry guard, stage shortcut, delete-target priority)
 * live in webview/lib/keyboardShortcuts.ts so they stay unit-testable.
 */

import { useEffect } from 'react';
import { useReactFlow } from '@xyflow/react';

import { useVsCodeApi } from './useVsCodeApi';
import { useEditorStore } from '../store/editorStore';
import { nextStageRequestId } from '../lib/stageRequest';
import {
  isTextEntryElement,
  isLegendToggleShortcut,
  altStageShortcut,
  resolveSingleDeleteTarget,
} from '../lib/keyboardShortcuts';
import { removableSelectedTables } from '../lib/canvasSelection';
import { applyClickAway, foldComposites, relationshipEdgeId } from '@erd-studio/renderer/editor';
import type { AnnotationFlowNode } from '@erd-studio/renderer/editor';
import type { WebviewMessage, RelationshipKey } from '../../src/types/messages';
import type { AnnotationColor } from '../../src/types/semantic';

/** Module-level clipboard for annotation copy/paste (not in Zustand — never drives rendering). */
type CopiedAnnotation = { text: string; color: AnnotationColor; width?: number; height?: number; linkedModel?: string };
let _copiedAnnotation: CopiedAnnotation | null = null;

/**
 * Resolve selected edge ids to relationship keys, dropping edges the model
 * batch will cascade (an edge touching a model that is being deleted). A
 * composite foreign key is one edge; its first pair is sent, and the host
 * removes the whole group (#133 L2).
 */
function selectedEdgesToRelationships(
  edgeIds: string[],
  relationships: Array<RelationshipKey & { compositeKey?: string }>,
  deletedModels: string[],
): RelationshipKey[] {
  const result: RelationshipKey[] = [];
  const edges = foldComposites(relationships);
  for (const edgeId of edgeIds) {
    const rel = edges.find((r) => relationshipEdgeId(r) === edgeId);
    if (!rel) continue;
    if (deletedModels.includes(rel.fromModel) || deletedModels.includes(rel.toModel)) continue;
    result.push({
      fromModel: rel.fromModel,
      fromColumn: rel.fromColumn,
      toModel: rel.toModel,
      toColumn: rel.toColumn,
    });
  }
  return result;
}

export function useCanvasShortcuts(): void {
  const vscode = useVsCodeApi();
  const reactFlowInstance = useReactFlow();

  useEffect(() => {
    const post = (message: WebviewMessage) => vscode.postMessage(message);

    const handleKeyDown = (e: KeyboardEvent) => {
      const s = useEditorStore.getState();
      const { domain, contextMenu, selectedAnnotation } = s;

      // Ctrl+F / Cmd+F: Focus search input (F402)
      // This should work regardless of focus state
      if ((e.ctrlKey || e.metaKey) && e.key === 'f') {
        e.preventDefault();
        s.focusSearchInput();
        return;
      }

      // Guard: Don't intercept if user is typing in an input field
      // (input / textarea / select / contentEditable). Everything below this
      // point is a canvas shortcut and must not steal printable characters.
      if (isTextEntryElement(document.activeElement)) {
        return;
      }

      // Shift+? : Toggle legend panel (after the guard so '?' can be typed)
      if (isLegendToggleShortcut(e)) {
        e.preventDefault();
        s.setLegendOpen(!s.legendOpen);
        return;
      }

      // Ctrl+C / Cmd+C: Copy selected annotation (skip if context menu is open)
      if ((e.ctrlKey || e.metaKey) && e.key === 'c' && selectedAnnotation && domain && !contextMenu) {
        const ann = domain.viewConfig.annotations?.find((a) => a.id === selectedAnnotation);
        if (ann) {
          e.preventDefault();
          _copiedAnnotation = {
            text: ann.text,
            color: ann.color ?? 'yellow',
            ...(ann.width != null ? { width: ann.width } : {}),
            ...(ann.height != null ? { height: ann.height } : {}),
            ...(ann.linkedModel ? { linkedModel: ann.linkedModel } : {}),
          };
        }
        return;
      }

      // Ctrl+V / Cmd+V: Paste copied annotation (skip if context menu is open)
      if ((e.ctrlKey || e.metaKey) && e.key === 'v' && _copiedAnnotation && domain && !domain.readOnly && !contextMenu) {
        e.preventDefault();
        const id = crypto.randomUUID();
        // Place relative to current viewport center
        const { x: vx, y: vy, zoom } = reactFlowInstance.getViewport();
        const container = document.querySelector('.react-flow');
        const rect = container?.getBoundingClientRect();
        const centerX = rect ? (rect.width / 2 - vx) / zoom : 200;
        const centerY = rect ? (rect.height / 2 - vy) / zoom : 200;
        post({
          type: 'addAnnotation',
          payload: {
            id,
            text: _copiedAnnotation.text,
            x: Math.round(centerX + 30),
            y: Math.round(centerY + 30),
            color: _copiedAnnotation.color,
            ...(_copiedAnnotation.width != null ? { width: _copiedAnnotation.width } : {}),
            ...(_copiedAnnotation.height != null ? { height: _copiedAnnotation.height } : {}),
            ...(_copiedAnnotation.linkedModel ? { linkedModel: _copiedAnnotation.linkedModel } : {}),
          },
        });
        s.setEditingAnnotationId(id);
        return;
      }

      // F2: Edit selected column (rename)
      if (e.key === 'F2' && s.selectedColumns.length === 1 && s.detailPanelOpen && domain && !domain.readOnly) {
        e.preventDefault();
        s.setEditingColumn(s.selectedColumns[0]);
        return;
      }

      // ESCAPE KEY: Close dialogs first, then deselect
      if (e.key === 'Escape') {
        e.preventDefault();

        // Close any open dialog (priority order)
        if (s.feedbackDialogOpen) {
          s.setFeedbackDialogOpen(false);
          return;
        }
        if (s.newModelDialogOpen) {
          s.setNewModelDialogOpen(false);
          return;
        }
        if (s.newFkDialogOpen) {
          s.setNewFkDialogOpen(false);
          s.clearFkDialogPrefill();
          s.clearFkDialogEditData();
          return;
        }
        if (s.addExistingModelDialogOpen) {
          s.setAddExistingModelDialogOpen(false);
          return;
        }

        // Clear column selection first (before deselecting model)
        if (s.selectedColumns.length > 0) {
          s.clearColumnSelection();
          return;
        }

        // No dialogs open — the two click-away steps, as a click on the
        // empty canvas takes them: an open detail panel closes (the table
        // stays selected, its lines lit), then the selection clears.
        if (applyClickAway(useEditorStore) !== 'none') {
          s.setHoverFocus(null);
          return;
        }

        // Nothing selected — if in select mode, return to pan mode
        if (s.canvasMode === 'select') {
          s.setCanvasMode('pan');
        }
        return;
      }

      // Shift+L: Trigger auto-layout
      if (e.shiftKey && e.key === 'L') {
        e.preventDefault();
        s.triggerAutoLayout();
        return;
      }

      // V / S: Canvas mode toggle (Figma-style)
      // No modifier keys — only fires when no input has focus (guarded above).
      if (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if ((e.key === 'v' || e.key === 'V') && s.canvasMode !== 'pan') {
          e.preventDefault();
          s.setCanvasMode('pan');
          return;
        }
        if ((e.key === 's' || e.key === 'S') && s.canvasMode !== 'select' && domain && !domain.readOnly) {
          e.preventDefault();
          s.setCanvasMode('select');
          return;
        }
      }

      // Alt+1/2: Switch stage tabs. Matched on e.code (Digit1/Digit2) because
      // macOS maps Option+1/2 to '¡'/'™' at the e.key level. Without a dbt
      // project there is no Physical stage, so Alt+2 does nothing.
      const targetStage = altStageShortcut(e, s.logicalOnly);
      if (targetStage) {
        e.preventDefault();
        if (domain && domain.stage !== targetStage) {
          post({ type: 'switchStage', payload: { stage: targetStage, requestId: nextStageRequestId() } });
        }
        return;
      }

      // DELETE KEY: Delete selected design models, annotations, or edges
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (!domain || domain.readOnly) return;

        const { selectedEdges, selectedNode, selectedColumns, detailPanelOpen } = s;

        // Priority -1: Multi-select delete (2+ items selected) — immediate, no confirmation.
        // Read React Flow's selection from the nodes array (source of truth for multi-select).
        const allSelectedNodes = s.nodes.filter((n) => n.selected);
        // Shared with the right-click menu (#389): tables on this diagram only,
        // never a comparison ghost (its name would make the host offer to
        // delete a table file that was never on the diagram).
        const selectedModelNames = removableSelectedTables(s.nodes, domain.models.map((m) => m.name));
        // graphTransformer namespaces annotation node IDs as `annotation-${id}` —
        // unwrap to the raw domain ID for the wire protocol.
        const selectedAnnotationIds = allSelectedNodes
          .filter((n): n is AnnotationFlowNode => n.type === 'annotation')
          .map((n) => n.data.annotationId);
        const totalSelected =
          selectedModelNames.length + selectedAnnotationIds.length + selectedEdges.length;

        if (totalSelected >= 2) {
          e.preventDefault();

          // Edges of a removed table go with it, so they are not named.
          const relationships = selectedEdgesToRelationships(selectedEdges, domain.relationships, selectedModelNames);
          const kinds = [selectedModelNames, selectedAnnotationIds, relationships].filter((list) => list.length > 0);
          if (kinds.length > 1) {
            // A mixed selection is one removal, so the toast's Undo brings all of it back.
            post({ type: 'removeItems', payload: { modelNames: selectedModelNames, annotationIds: selectedAnnotationIds, relationships } });
          } else if (selectedModelNames.length > 0) {
            post({ type: 'removeModels', payload: { modelNames: selectedModelNames } });
          } else if (selectedAnnotationIds.length > 0) {
            post({ type: 'removeAnnotations', payload: { ids: selectedAnnotationIds } });
          } else if (relationships.length > 0) {
            post({ type: 'removeRelationships', payload: { relationships } });
          }

          s.selectNode(null);
          s.selectAnnotation(null);
          s.setSelectedEdges([]);
          return;
        }

        // Single-item delete. Priority order lives in resolveSingleDeleteTarget:
        // annotation > columns > model > edges. Columns must beat the model so
        // Delete with column rows selected removes the columns, not the table.
        const deleteTarget = resolveSingleDeleteTarget({
          selectedAnnotation,
          selectedNode,
          modelExists: !!selectedNode && domain.models.some((m) => m.name === selectedNode),
          selectedColumnCount: selectedColumns.length,
          detailPanelOpen,
          selectedEdgeCount: selectedEdges.length,
        });

        // Priority 0: Delete selected annotation (no confirmation — undo exists)
        if (deleteTarget === 'annotation' && selectedAnnotation) {
          e.preventDefault();
          post({ type: 'removeAnnotation', payload: { id: selectedAnnotation } });
          s.selectAnnotation(null);
          return;
        }

        // Priority 1: Delete selected columns (immediate)
        if (deleteTarget === 'columns' && selectedNode) {
          e.preventDefault();
          post({ type: 'removeColumns', payload: { modelName: selectedNode, columnNames: selectedColumns } });
          s.clearColumnSelection();
          return;
        }

        // Priority 2: Remove the selected table (immediate: the host's toast offers Undo)
        if (deleteTarget === 'model' && selectedNode) {
          e.preventDefault();
          post({ type: 'removeModel', payload: { modelName: selectedNode } });
          s.selectNode(null);
          s.setDetailPanelOpen(false);
          return;
        }

        // Priority 3: Delete selected edges (no confirmation, immediate)
        if (deleteTarget === 'edges') {
          e.preventDefault();
          const relationships = selectedEdgesToRelationships(selectedEdges, domain.relationships, []);
          if (relationships.length === 1) {
            post({ type: 'removeRelationship', payload: relationships[0] });
          } else if (relationships.length > 1) {
            post({ type: 'removeRelationships', payload: { relationships } });
          }
          return;
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
    // vscode is a module-level singleton and the React Flow instance is stable
    // for the life of the provider — the listener is registered once.
  }, [vscode, reactFlowInstance]);
}
