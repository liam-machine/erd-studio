/**
 * Toolbar — main control bar for the graph editor.
 *
 * Top centre of the canvas, as a row of glass islands:
 * - the diagram's name and layer
 * - Undo and Redo
 * - Layout, with its settings
 * - Search, and **View**: how the diagram is drawn (`ViewMenu`)
 * - **dbt**: compare, refresh and copy a command (`DbtMenu`; dbt projects only)
 * - **+ Add**
 *
 * Zoom and Fit are at the bottom left, beside the counts (`ZoomControls`).
 * Export, Open file and Send feedback are in the "…" menu at the top right.
 * The same controls show at every width: a narrow editor folds labels to
 * icons and the search box to a button, and drops only the diagram's name,
 * which the editor's tab shows too (Toolbar.css, "Narrow editors").
 *
 * The stage tabs sit under the row in the same Panel. Without a dbt project
 * (`logicalOnly`) there is no Physical stage, so neither the tabs nor the dbt
 * menu is rendered at all.
 */

import { useState, useCallback, useEffect, useLayoutEffect, useRef, useMemo } from 'react';
import { Panel, useReactFlow } from '@xyflow/react';

import { useVsCodeApi } from '../../hooks/useVsCodeApi';
import { useEditorStore } from '../../store/editorStore';
import { GUIDE_TARGETS } from '../../../src/types/onboardingGuide';
import { useFirstOpenAutoLayout } from '../../hooks/useFirstOpenAutoLayout';
import { useRevealRelationship } from '../../hooks/useRevealRelationship';
import { useRevealTable } from '../../hooks/useRevealTable';
import { otherProjectMatches, searchElsewhereLabel } from './searchElsewhere';
import { searchRoom } from './searchRoom';
import { GO_TO_TABLE_QUERY_MAX } from '../../../src/types/messages';
import { layoutFailureSummary, type LayoutFallbackRung } from '../../../src/types/webviewError';
import {
  runElkLayout,
  layoutFailureReport,
  layoutOutcomeLogMessage,
  layoutOutcomeNotice,
  layoutFailureNotice,
  classifyLayoutFailure,
  layoutLeftTablesInPlace,
  layoutUnchangedNotice,
  tableTypeBandCount,
  detectLayerBound,
  detectStrategy,
  type PartitionStrategy,
  type SpacingPreset,
  type LayoutDirection,
  type LayoutOutcome,
} from '../../lib/elkLayout';
import { FIRST_OPEN_LAYOUT, buildLayoutOptions } from '../../lib/firstOpenLayout';
import {
  IconChevronDown, IconExport, IconFeedback, IconFile, IconLayout, IconMore, IconPlus, IconRedo, IconRelayout, IconUndo,
} from './toolbarIcons';
import { StageTabs } from './StageTabs';
import { ConvertInfo } from './ConvertInfo';
import { ViewMenu } from './ViewMenu';
import { ComparingPill, DbtMenu } from './DbtMenu';
import { useToolbarMenu } from './useToolbarMenu';
import { FIT_MAX_ZOOM, fitViewPadding, comparePanelInset, measureTopInsetFrom } from '../../lib/fitViewPadding';
import { isSingleLayerProject, matchesTableSearch } from '@erd-studio/renderer/editor';
import type { TableFlowNode, FkFlowEdge, AnnotationFlowNode, AnnotationFlowEdge } from '@erd-studio/renderer/editor';
import { ADD_EXISTING_TABLES_LABEL, ADD_MENU_LABEL } from '../../../src/types/canvasLabels';
import type { WebviewMessage } from '../../hooks/useMessageBus';
import './Toolbar.css';

/** Clearance the open search box keeps from the corner pill and the left edge. */
const SEARCH_ROOM_GAP = 8;

/** Why "+ Add → New Relationship" is greyed out on a diagram with no tables. */
export const NO_TABLES_FOR_RELATIONSHIP = 'This diagram has no tables yet — add one first';

/**
 * The layout popover's "Max per …" row, worded for the flow direction: a
 * left-to-right layout (`RIGHT`) stacks each layer as a column, a
 * top-to-bottom one (`DOWN`) as a row.
 */
export function layerBoundWording(direction: LayoutDirection): { label: string; unit: string; hint: string } {
  return direction === 'DOWN'
    ? { label: 'Max per row', unit: 'per row', hint: 'lower = taller layout, higher = wider layout' }
    : { label: 'Max per column', unit: 'per column', hint: 'lower = wider layout, higher = taller layout' };
}

// ---------------------------------------------------------------------------
// Layer badge display
// ---------------------------------------------------------------------------

// Fallback abbreviations for when layerConfig is not available
const LAYER_ABBREV_FALLBACK: Record<string, string> = {
  bronze: 'BRZ',
  silver: 'SLV',
  gold: 'GLD',
};

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

interface ToolbarProps {
  nodes: (TableFlowNode | AnnotationFlowNode)[];
  edges: (FkFlowEdge | AnnotationFlowEdge)[];
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function Toolbar({ nodes, edges }: ToolbarProps) {
  const vscode = useVsCodeApi();
  const reactFlowInstance = useReactFlow();
  const { fitView, getNode } = reactFlowInstance;
  const domain = useEditorStore((s) => s.domain);
  const setDomain = useEditorStore((s) => s.setDomain);
  const setNewModelDialogOpen = useEditorStore((s) => s.setNewModelDialogOpen);
  const setNewFkDialogOpen = useEditorStore((s) => s.setNewFkDialogOpen);
  const setAddExistingModelDialogOpen = useEditorStore((s) => s.setAddExistingModelDialogOpen);
  const searchQuery = useEditorStore((s) => s.searchQuery);
  const setSearchQuery = useEditorStore((s) => s.setSearchQuery);
  const selectNode = useEditorStore((s) => s.selectNode);
  const setDetailPanelOpen = useEditorStore((s) => s.setDetailPanelOpen);
  const registerSearchFocus = useEditorStore((s) => s.registerSearchFocus);
  const registerAutoLayout = useEditorStore((s) => s.registerAutoLayout);
  const setToastMessage = useEditorStore((s) => s.setToastMessage);
  // Read by runLayout through a ref, so a toast does not re-register the layout.
  const toastActions = useEditorStore((s) => s.toastActions);
  const toastActionsRef = useRef(toastActions);
  toastActionsRef.current = toastActions;
  const recordError = useEditorStore((s) => s.recordError);
  const logicalOnly = useEditorStore((s) => s.logicalOnly);
  // Auto layout state
  const [isLayouting, setIsLayouting] = useState(false);
  const [layoutOptionsOpen, setLayoutOptionsOpen] = useState(false);
  const [layoutDirty, setLayoutDirty] = useState(false);
  // The popover starts on the first-open layout's choices (lib/firstOpenLayout.ts,
  // shared with the draft preview so a draft is laid out as its diagram will be).
  const [partitionStrategy, setPartitionStrategy] = useState<PartitionStrategy>(FIRST_OPEN_LAYOUT.partitionStrategy);
  const [layerBound, setLayerBound] = useState(FIRST_OPEN_LAYOUT.layerBound);
  const [layoutDirection, setLayoutDirection] = useState<LayoutDirection>(FIRST_OPEN_LAYOUT.direction);
  const [spacingPreset, setSpacingPreset] = useState<SpacingPreset>(FIRST_OPEN_LAYOUT.spacing);
  const layoutGroupRef = useToolbarMenu(layoutOptionsOpen, () => setLayoutOptionsOpen(false));

  // Model dropdown state
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const modelDropdownRef = useToolbarMenu(modelDropdownOpen, () => setModelDropdownOpen(false));

  // The "…" menu (Export / Open file / Send feedback).
  const [cornerMenuOpen, setCornerMenuOpen] = useState(false);
  const cornerMenuRef = useToolbarMenu(cornerMenuOpen, () => setCornerMenuOpen(false));
  /** The corner's own box, whose right edge is pinned to the canvas edge. */
  const cornerRef = useRef<HTMLDivElement>(null);
  /** The widest toolbar row; the container is centred, so this is its right edge. */
  const toolbarRowRef = useRef<HTMLDivElement>(null);
  // Search input ref (for Ctrl+F focus)
  const searchInputRef = useRef<HTMLInputElement>(null);

  // Compute matching node IDs for search
  const matchingNodeIds = useMemo(() => {
    if (!searchQuery.trim()) return [];
    const query = searchQuery.toLowerCase();
    return nodes
      .filter((node) => node.type === 'model' && matchesTableSearch(node.data as TableFlowNode['data'], query))
      .map((node) => node.id);
  }, [searchQuery, nodes]);

  // A search that finds no table here but some elsewhere in the project:
  // the hint opens Go to Table with it filled in (logical stage only, where
  // the host lists the project's tables).
  const elsewhereCount = useMemo(() => {
    if (!searchQuery.trim() || matchingNodeIds.length > 0 || domain?.stage !== 'logical') return 0;
    return otherProjectMatches(domain.existingModels, nodes.map((n) => n.id), searchQuery);
  }, [searchQuery, matchingNodeIds, domain, nodes]);

  // Keyed on the toolbar existing at all: this component renders nothing
  // without a domain, and an effect that ran during that gap would observe a
  // null row and never look again.
  const toolbarRendered = domain !== null;

  // --- Search room: how far the open search box may grow -------------------

  /**
   * On a narrow editor the centred row has little room either side, and the
   * open search box (Toolbar.css, "Narrow editors") would push it under the
   * corner pill and off the left edge. The room is published as
   * `--toolbar-search-room` on the row; the CSS uses it only below 900px.
   * `searchRoom` is the same whatever width the input has now, so a re-measure
   * after it is applied does not change it (the 2px hysteresis absorbs
   * sub-pixel noise), and nothing here runs on pointer movement.
   */
  const lastSearchRoomRef = useRef<number | null>(null);
  const measureSearchRoom = useCallback(() => {
    const row = toolbarRowRef.current;
    const input = searchInputRef.current;
    if (!row || !input) return;
    const rowRect = row.getBoundingClientRect();
    const inputWidth = input.getBoundingClientRect().width;
    if (rowRect.width <= 0 || inputWidth <= 0) return;
    const cornerRect = cornerRef.current?.getBoundingClientRect();
    const room = searchRoom({
      inputWidth,
      rowLeft: rowRect.left,
      rowRight: rowRect.right,
      rightLimit: cornerRect && cornerRect.width > 0 ? cornerRect.left : window.innerWidth,
      gap: SEARCH_ROOM_GAP,
    });
    const last = lastSearchRoomRef.current;
    if (last !== null && Math.abs(room - last) < 2) return;
    lastSearchRoomRef.current = room;
    row.style.setProperty('--toolbar-search-room', `${room}px`);
  }, []);

  useLayoutEffect(() => {
    if (!toolbarRendered) return;
    measureSearchRoom();
    const observer =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => measureSearchRoom()) : null;
    if (observer && toolbarRowRef.current) observer.observe(toolbarRowRef.current);
    window.addEventListener('resize', measureSearchRoom);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', measureSearchRoom);
    };
  }, [measureSearchRoom, toolbarRendered]);

  // --- Search handlers -----------------------------------------------------

  const handleSearchKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter' && matchingNodeIds.length > 0) {
        e.preventDefault();
        const firstMatchId = matchingNodeIds[0];
        const node = getNode(firstMatchId);
        if (node) {
          selectNode(firstMatchId);
          setDetailPanelOpen(true);
          // Pan to the matched node with animation
          fitView({ nodes: [{ id: firstMatchId }], duration: 300, padding: 0.3 });
        }
      } else if (e.key === 'Escape') {
        // Clear search on Escape
        setSearchQuery('');
        searchInputRef.current?.blur();
      }
    },
    [matchingNodeIds, getNode, selectNode, setDetailPanelOpen, fitView, setSearchQuery],
  );

  /** Register search focus function for Ctrl+F shortcut (F402) */
  useEffect(() => {
    const focusFn = () => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    };
    registerSearchFocus(focusFn);
    return () => registerSearchFocus(null);
  }, [registerSearchFocus]);

  // --- New Model handlers --------------------------------------------------

  const handleNewModel = useCallback(() => {
    setModelDropdownOpen(false);
    setNewModelDialogOpen(true);
  }, [setNewModelDialogOpen]);

  const handleAddExistingModel = useCallback(() => {
    setModelDropdownOpen(false);
    setAddExistingModelDialogOpen(true);
  }, [setAddExistingModelDialogOpen]);

  const handleNewRelationship = useCallback(() => {
    setNewFkDialogOpen(true);
  }, [setNewFkDialogOpen]);

  const setEditingAnnotationId = useEditorStore((s) => s.setEditingAnnotationId);
  const handleNewAnnotation = useCallback(() => {
    setModelDropdownOpen(false);
    // Place annotation near the center of the viewport
    const { x, y, zoom } = reactFlowInstance.getViewport();
    const viewportCenterX = (-x + window.innerWidth / 2) / zoom;
    const viewportCenterY = (-y + window.innerHeight / 2) / zoom;
    const id = crypto.randomUUID();
    vscode.postMessage({
      type: 'addAnnotation',
      payload: { id, text: '', x: Math.round(viewportCenterX), y: Math.round(viewportCenterY) },
    });
    setEditingAnnotationId(id);
  }, [vscode, setEditingAnnotationId]);

  // --- Auto Layout handlers ------------------------------------------------

  /**
   * Lay the diagram out with ELK and send the result to the host. `save`:
   * written (the Layout button, Shift+L, a first-open layout the host says is
   * the user's own); otherwise the first-open layout is posted with `unsaved`
   * and the host only holds it.
   */
  const runLayout = useCallback(async (firstOpen = false, save = !firstOpen) => {
    if (!domain || nodes.length === 0 || isLayouting) {
      return;
    }

    setIsLayouting(true);
    // An earlier layout's failure toast (#294) waits for its close; this run
    // tells its own outcome, so the old words must not sit over the new layout.
    if (toastActionsRef.current) setToastMessage(null);
    const startedAt = performance.now();
    // Usage telemetry (2.0 B17): the stack-safe fallback, the fallback that
    // produced the layout, and a failure's class and size buckets (never its
    // text; the counts and the message go to the extension's own log only).
    let fallback = false;
    let rung: LayoutFallbackRung | undefined;
    // How the layout that worked was produced: a fallback or the grid is
    // written to the ERD Studio output, and the user is told when grouping
    // was dropped or the grid was used.
    let outcome: LayoutOutcome | undefined;
    // Filter to model nodes/FK edges only — annotations are exempt from auto-layout.
    const modelNodes = nodes.filter((n): n is import('@erd-studio/renderer/editor').TableFlowNode => n.type === 'model');
    const fkEdges = edges.filter((e): e is import('@erd-studio/renderer/editor').FkFlowEdge => e.type === 'fk');
    const reportLayout = (ok: boolean, err?: unknown) => {
      const ms = Math.round(performance.now() - startedAt);
      const failed = ok ? undefined : layoutFailureReport(err, { tables: modelNodes.length, relationships: fkEdges.length });
      // A layout that worked but not as asked: the counts and what happened, for the extension's own log only.
      const degraded = ok && outcome ? layoutOutcomeLogMessage(outcome) : undefined;
      const degradedLog = degraded === undefined ? undefined : layoutFailureReport(new Error(degraded), { tables: modelNodes.length, relationships: fkEdges.length }).log;
      const done: WebviewMessage = {
        type: 'layoutFinished',
        payload: {
          ms,
          ok,
          ...(firstOpen ? { firstOpen } : {}),
          ...(failed ?? {}),
          ...(fallback ? { fallback: true as const } : {}),
          ...(ok && rung !== undefined ? { rung } : {}),
          ...(degradedLog ? { log: degradedLog } : {}),
        },
      };
      vscode.postMessage(done);
      // The Send Feedback diagnostics' recent canvas errors: fixed words only.
      if (failed) recordError('layout', `Auto layout failed (${layoutFailureSummary(failed, ms)})`);
    };

    try {
      const positions = await runElkLayout(
        modelNodes,
        fkEdges,
        buildLayoutOptions(
          { partitionStrategy, layerBound, direction: layoutDirection, spacing: spacingPreset },
          modelNodes.length,
          domain.viewConfig.layoutOptions,
        ),
        partitionStrategy,
        { onStackFallback: () => { fallback = true; }, onFallbackRung: (r) => { rung = r; }, onOutcome: (o) => { outcome = o; } },
      );

      // Optimistic update: update domain in store so React Flow re-renders
      const updatedDomain = {
        ...domain,
        viewConfig: {
          ...domain.viewConfig,
          positions,
        },
      };
      setDomain(updatedDomain);

      // Wait one frame for React to flush, then fit viewport
      requestAnimationFrame(() => {
        fitView({ padding: fitViewPadding(measureTopInsetFrom(toolbarRowRef.current), comparePanelInset(toolbarRowRef.current)), maxZoom: FIT_MAX_ZOOM });
      });

      // To the extension host: saved, or (an open's layout) held without a write.
      const message: WebviewMessage = {
        type: 'updatePositions',
        payload: { positions, ...(save ? {} : { unsaved: true as const }) },
      };
      vscode.postMessage(message);
      reportLayout(true);
      setLayoutDirty(false);
      // A grid after a failure (a timeout among them, #294) says so in plain words, with its buttons.
      const notice = outcome ? layoutOutcomeNotice(outcome, modelNodes.length) : undefined;
      if (notice) setToastMessage(notice.message, notice.actions);
      // A re-applied layout that moved nothing would look like it never ran.
      else if (!firstOpen && layoutLeftTablesInPlace(modelNodes, positions)) {
        setToastMessage(layoutUnchangedNotice(outcome, tableTypeBandCount(modelNodes)));
      }
    } catch (err) {
      reportLayout(false, err);
      console.error('[Toolbar] Auto layout failed:', err);
      // Even the grid failed, so nothing is sent and the tables stay where
      // they were. Plain words by the failure's class, never the error's text
      // (#294): that went to the ERD Studio log through `layoutFinished`.
      const notice = layoutFailureNotice(classifyLayoutFailure(err), false);
      setToastMessage(notice.message, notice.actions);
    } finally {
      setIsLayouting(false);
    }
  }, [domain, nodes, edges, isLayouting, partitionStrategy, layerBound, layoutDirection, spacingPreset, setDomain, fitView, vscode, setToastMessage, recordError]);

  const handleAutoLayout = useCallback(() => {
    if (!domain || nodes.length === 0 || isLayouting) {
      return;
    }
    runLayout();
  }, [domain, nodes, isLayouting, runLayout]);

  /**
   * First open of a domain with no stored positions (the host sets
   * `domainLoaded.autoLayout`): run the same layout once, saved only when the
   * host says it is the user's own (`saveLayout`).
   */
  useFirstOpenAutoLayout(runLayout, domain, nodes, isLayouting);

  /** The sidebar's Open in Diagram: select and centre a relationship once the layout above has settled. */
  useRevealRelationship(isLayouting);
  useRevealTable(isLayouting);

  /** Register auto-layout function for Shift+L shortcut */
  useEffect(() => {
    registerAutoLayout(handleAutoLayout);
    return () => registerAutoLayout(null);
  }, [registerAutoLayout, handleAutoLayout]);

  // --- Undo/Redo handlers ----------------------------------------------------

  const handleUndo = useCallback(() => {
    const message: WebviewMessage = { type: 'undo' };
    vscode.postMessage(message);
  }, [vscode]);

  const handleRedo = useCallback(() => {
    const message: WebviewMessage = { type: 'redo' };
    vscode.postMessage(message);
  }, [vscode]);

  // --- View File handler ----------------------------------------------------

  const handleViewFile = useCallback(() => {
    setCornerMenuOpen(false);
    const message: WebviewMessage = { type: 'viewFile' };
    vscode.postMessage(message);
  }, [vscode]);

  // --- Export handler --------------------------------------------------------
  // The host asks for the format and what to do with the text; it always
  // exports the logical (design) stage, so the button shows on both stages.

  const handleExport = useCallback(() => {
    setCornerMenuOpen(false);
    const message: WebviewMessage = { type: 'exportDiagram' };
    vscode.postMessage(message);
  }, [vscode]);

  const setFeedbackDialogOpen = useEditorStore((s) => s.setFeedbackDialogOpen);
  const handleSendFeedback = useCallback(() => {
    setCornerMenuOpen(false);
    setFeedbackDialogOpen(true);
  }, [setFeedbackDialogOpen]);

  // --- Early return if no domain -------------------------------------------

  if (!domain) {
    return null;
  }

  const isReadOnly = domain.readOnly;
  const exportTitle = domain.stage === 'physical'
    ? 'Export the logical design as Mermaid or DBML (the physical stage is not exported)'
    : 'Export as DBML or Mermaid';

  // Use layerConfig for dynamic abbreviation and color, with fallbacks
  const layerAbbrev = domain.layerConfig?.abbreviation
    ?? LAYER_ABBREV_FALLBACK[domain.layer]
    ?? domain.layer.substring(0, 3).toUpperCase();
  const layerColor = domain.layerConfig?.color;
  const layerLabel = domain.layerConfig?.label ?? domain.layer;

  // --- Render --------------------------------------------------------------

  return (
    <>
      <Panel position="top-center" className="toolbar-container">
        {/* Row 1: Controls, as glass islands (identity, canvas, arrange, view,
            actions), the way a macOS unified toolbar groups its items. */}
        <div className="toolbar toolbar--attached-bottom" ref={toolbarRowRef}>
        <div className="toolbar__island toolbar__island--identity">
        {/* Domain info */}
        <div className="toolbar__section toolbar__domain">
          <span className="toolbar__domain-name">{domain.domain}</span>
          {/* "[GLD] Gold layer": the abbreviation the table badges use, then
              the label. Not in a single-layer project, which has nothing to
              tell apart. */}
          {!isSingleLayerProject(domain) && (
            <span
              className="toolbar__layer-badge"
              title={`This diagram belongs to the ${layerLabel} layer. It can show tables from any layer.`}
            >
              <span
                className={`toolbar__layer-abbrev${layerColor ? '' : ` toolbar__layer-abbrev--${domain.layer}`}`}
                style={layerColor ? {
                  backgroundColor: `${layerColor}33`, // 20% opacity
                  color: layerColor,
                } : undefined}
              >
                {layerAbbrev}
              </span>
              {layerLabel} layer
            </span>
          )}
          {/* A project from before 2.0: "i", with Convert to DBML… (logical stage only). */}
          <ConvertInfo />
        </div>
        </div>

        {/* Undo/Redo — hidden in read-only mode */}
        {!isReadOnly && (
          <div className="toolbar__island toolbar__island--history">
            <div className="toolbar__section toolbar__undo-redo">
              <button
                className="toolbar__button"
                onClick={handleUndo}
                title="Undo (Ctrl+Z)"
                aria-label="Undo"
              >
                <IconUndo />
              </button>
              <button
                className="toolbar__button"
                onClick={handleRedo}
                title="Redo (Ctrl+Shift+Z)"
                aria-label="Redo"
              >
                <IconRedo />
              </button>
            </div>
          </div>
        )}

        <div className="toolbar__island toolbar__island--arrange">
        {/* Auto Layout + options */}
        <div className="toolbar__section">
          <div className="toolbar__split-group" ref={layoutGroupRef} data-guide={GUIDE_TARGETS.canvasLayout}>
            <button
              className={`toolbar__split-main${layoutDirty ? ' toolbar__split-main--dirty' : ''}`}
              onClick={handleAutoLayout}
              disabled={isLayouting || nodes.length === 0}
              title={layoutDirty ? 'Options changed — click to re-run layout (Shift+L)' : 'Auto-layout all tables (Shift+L)'}
              aria-label="Auto-layout nodes"
            >
              {isLayouting ? <span className="toolbar__spinner" /> : (layoutDirty ? <IconRelayout /> : <IconLayout />)}
              <span className="toolbar__label">Layout</span>
            </button>
            <span className="toolbar__split-sep" aria-hidden="true" />
            <button
              className={`toolbar__split-caret${layoutOptionsOpen ? ' toolbar__split-caret--active' : ''}`}
              onClick={() => setLayoutOptionsOpen((o) => !o)}
              title="Layout settings"
              aria-label="Layout settings"
              aria-expanded={layoutOptionsOpen}
            >
              <IconChevronDown size={12} />
            </button>
            {layoutOptionsOpen && (
              <div
                className="toolbar__lp"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); handleAutoLayout(); }
                }}
              >
                {/* Header */}
                <div className="toolbar__lp-header">
                  <span className="toolbar__lp-title">Auto Layout</span>
                  <kbd className="toolbar__lp-kbd">Shift+L</kbd>
                </div>

                {/* Grouping */}
                <div className="toolbar__lp-section">
                  <span className="toolbar__lp-label">Grouping</span>
                  {(() => {
                    const modelOnly = nodes.filter((n): n is TableFlowNode => n.type === 'model');
                    const fkOnly = edges.filter((e): e is FkFlowEdge => e.type === 'fk');
                    const resolved = partitionStrategy === 'auto' ? detectStrategy(modelOnly, fkOnly) : null;
                    return (
                      <div className="toolbar__lp-track">
                        {([
                          ['auto',  'Auto'],
                          ['role',  'Table type'],
                          ['depth', 'Join depth'],
                          ['none',  'None'],
                        ] as [PartitionStrategy, string][]).map(([s, label]) => (
                          <button
                            key={s}
                            className={[
                              'toolbar__lp-pill',
                              partitionStrategy === s ? 'toolbar__lp-pill--on' : '',
                              resolved && s === resolved ? 'toolbar__lp-pill--auto-resolved' : '',
                            ].filter(Boolean).join(' ')}
                            onClick={() => { setPartitionStrategy(s); setLayoutDirty(true); }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    );
                  })()}
                  <span className="toolbar__lp-desc">
                    {partitionStrategy === 'auto' ? (() => {
                      const r = detectStrategy(nodes.filter((n): n is TableFlowNode => n.type === 'model'), edges.filter((e): e is FkFlowEdge => e.type === 'fk'));
                      return r === 'role'
                        ? 'Using Table type — your tables have roles assigned.'
                        : r === 'depth'
                        ? 'Using Join depth — no roles, but relationships exist.'
                        : 'Using None — no roles or relationships to group by.';
                    })()
                    : partitionStrategy === 'role'
                    ? 'Groups tables by their assigned role: dimensions first, then reference tables, facts, bridge tables, and aggregates.'
                    : partitionStrategy === 'depth'
                    ? 'Arranges tables so that relationship lines flow in one direction, reducing crossings.'
                    : 'No grouping. Tables are placed freely to reduce line crossings.'}
                  </span>
                  {/* Each note on a line of its own, so the description never
                      runs into one paragraph; the reminder carries the amber
                      dot of the dirty Layout / Re-apply buttons. */}
                  {(partitionStrategy === 'role' || partitionStrategy === 'none')
                    && tableTypeBandCount(nodes.filter((n): n is TableFlowNode => n.type === 'model')) < 2 && (
                    <span className="toolbar__lp-desc toolbar__lp-desc--note">
                      These tables have no table types to group by, so Table type and None arrange them the same way.
                    </span>
                  )}
                  {layoutDirty && (
                    <span className="toolbar__lp-desc toolbar__lp-desc--reminder">
                      Press Re-apply Layout to use these choices.
                    </span>
                  )}
                </div>

                {/* Direction + Spacing side by side */}
                <div className="toolbar__lp-columns">
                  <div className="toolbar__lp-section">
                    <span className="toolbar__lp-label">Direction</span>
                    <div className="toolbar__lp-track">
                      {(['RIGHT', 'DOWN'] as LayoutDirection[]).map((d) => (
                        <button
                          key={d}
                          className={`toolbar__lp-pill${layoutDirection === d ? ' toolbar__lp-pill--on' : ''}`}
                          onClick={() => { setLayoutDirection(d); setLayoutDirty(true); }}
                          title={d === 'RIGHT' ? 'Sources left, derived right' : 'Sources top, derived bottom'}
                        >
                          {d === 'RIGHT' ? '→' : '↓'}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="toolbar__lp-section">
                    <span className="toolbar__lp-label">Spacing</span>
                    <div className="toolbar__lp-track">
                      {(['S', 'M', 'L'] as SpacingPreset[]).map((p) => (
                        <button
                          key={p}
                          className={`toolbar__lp-pill${spacingPreset === p ? ' toolbar__lp-pill--on' : ''}`}
                          onClick={() => { setSpacingPreset(p); setLayoutDirty(true); }}
                          title={p === 'S' ? 'Compact' : p === 'M' ? 'Default' : 'Wide'}
                        >
                          {p}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                {/* Max per column (left to right) or row (top to bottom) */}
                <div className="toolbar__lp-section">
                  <span className="toolbar__lp-label">{layerBoundWording(layoutDirection).label}</span>
                  <div className="toolbar__lp-layer-row">
                    <input
                      type="number"
                      className={`toolbar__lp-input${partitionStrategy === 'auto' ? ' toolbar__lp-input--auto' : ''}`}
                      value={partitionStrategy === 'auto' ? detectLayerBound(nodes.filter((n) => n.type === 'model').length) : layerBound}
                      min={1}
                      max={20}
                      disabled={partitionStrategy === 'auto'}
                      onChange={(e) => { setLayerBound(Math.max(1, Math.min(20, Number(e.target.value)))); setLayoutDirty(true); }}
                    />
                    {partitionStrategy === 'auto' ? (
                      <span className="toolbar__lp-desc">auto — {detectLayerBound(nodes.filter((n) => n.type === 'model').length)} {layerBoundWording(layoutDirection).unit} for {nodes.filter((n) => n.type === 'model').length} tables</span>
                    ) : (
                      <span className="toolbar__lp-desc">{layerBoundWording(layoutDirection).hint}</span>
                    )}
                  </div>
                </div>

                {/* Apply */}
                <button
                  className={`toolbar__lp-apply${layoutDirty ? ' toolbar__lp-apply--dirty' : ''}`}
                  onClick={handleAutoLayout}
                  disabled={isLayouting || nodes.length === 0}
                >
                  {isLayouting ? 'Running...' : layoutDirty ? '↺ Re-apply Layout' : 'Apply Layout'}
                  <kbd className="toolbar__lp-apply-key">↵</kbd>
                </button>
              </div>
            )}
          </div>

        </div>
        </div>

        <div className="toolbar__island toolbar__island--view">
        {/* Search (F402) */}
        <div className="toolbar__section toolbar__search">
          <span className="toolbar__search-icon" aria-hidden="true">
            <svg viewBox="0 0 14 14" focusable="false">
              <circle cx="6" cy="6" r="4.25" />
              <path d="M9.25 9.25 L12.5 12.5" />
            </svg>
          </span>
          <input
            ref={searchInputRef}
            type="text"
            className="toolbar__search-input"
            placeholder="Search tables…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            aria-label="Search tables"
          />
          {searchQuery && (
            <span className="toolbar__search-count">
              {matchingNodeIds.length}
            </span>
          )}
          {elsewhereCount > 0 && (
            <button
              type="button"
              className="toolbar__search-elsewhere"
              onClick={() => vscode.postMessage({ type: 'goToTable', payload: { query: searchQuery.trim().slice(0, GO_TO_TABLE_QUERY_MAX) } })}
              title="Go to Table… with this search"
            >
              {searchElsewhereLabel(elsewhereCount)}
            </button>
          )}
        </div>

        <ViewMenu />
        </div>

        {/* A dbt project only, on every stage */}
        {!logicalOnly && (
          <div className="toolbar__island toolbar__island--dbt">
            <DbtMenu stage={domain.stage} nodes={nodes} />
          </div>
        )}

        {/* Add Dropdown — hidden in read-only mode */}
        {!isReadOnly && (
          <div className="toolbar__island toolbar__island--actions">
            <div className="toolbar__section">
              <div className="toolbar__dropdown" ref={modelDropdownRef}>
                <button
                  className="toolbar__dropdown-trigger toolbar__dropdown-trigger--primary"
                  data-guide={GUIDE_TARGETS.canvasAdd}
                  onClick={() => setModelDropdownOpen(!modelDropdownOpen)}
                  title="Add table or relationship"
                  aria-label="Add table or relationship"
                  aria-haspopup="menu"
                  aria-expanded={modelDropdownOpen}
                >
                  <IconPlus size={14} />
                  <span className="toolbar__label">{ADD_MENU_LABEL}</span>
                  <span className="toolbar__dropdown-arrow"><IconChevronDown size={11} /></span>
                </button>
                {modelDropdownOpen && (
                  <div className="toolbar__dropdown-menu" role="menu">
                    <button
                      className="toolbar__dropdown-item"
                      onClick={handleNewModel}
                      role="menuitem"
                    >
                      New Table
                    </button>
                    <button
                      className="toolbar__dropdown-item"
                      onClick={handleAddExistingModel}
                      role="menuitem"
                    >
                      {`${ADD_EXISTING_TABLES_LABEL}…`}
                    </button>
                    <button
                      className="toolbar__dropdown-item"
                      onClick={() => { setModelDropdownOpen(false); handleNewRelationship(); }}
                      role="menuitem"
                      disabled={domain.models.length === 0}
                      title={domain.models.length === 0 ? NO_TABLES_FOR_RELATIONSHIP : undefined}
                    >
                      New Relationship…
                    </button>
                    <div className="toolbar__dropdown-divider" />
                    <button
                      className="toolbar__dropdown-item"
                      onClick={handleNewAnnotation}
                      role="menuitem"
                      title="Put a note in the middle of the canvas, or double-click where you want one"
                    >
                      New Note
                      <span className="toolbar__dropdown-key" aria-hidden="true">Double-click</span>
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
        </div>

        {/* Row 2: Stage tabs (attached below toolbar) — a lone Logical tab says nothing */}
        {!logicalOnly && (
          <div className="toolbar__stages">
            <StageTabs activeStage={domain.stage} readOnly={isReadOnly} />
            <ComparingPill stage={domain.stage} />
          </div>
        )}
      </Panel>

      {/* What is done with the diagram as a whole, one menu at every width. */}
      <Panel position="top-right" className="toolbar__corner">
        <div className="toolbar__corner-actions" ref={cornerRef}>
          <div className="toolbar__corner-menu" ref={cornerMenuRef}>
            <button
              className={`toolbar__corner-trigger${cornerMenuOpen ? ' toolbar__corner-trigger--active' : ''}`}
              data-guide={GUIDE_TARGETS.canvasFile}
              onClick={() => setCornerMenuOpen((open) => !open)}
              title="Export, open file, send feedback"
              aria-label="More actions"
              aria-haspopup="menu"
              aria-expanded={cornerMenuOpen}
            >
              <IconMore />
            </button>
            {cornerMenuOpen && (
              <div className="toolbar__dropdown-menu toolbar__corner-list" role="menu">
                <button className="toolbar__dropdown-item" onClick={handleExport} role="menuitem" title={exportTitle}>
                  <span className="toolbar__glyph" aria-hidden="true"><IconExport /></span> Export as Mermaid or DBML…
                </button>
                <button className="toolbar__dropdown-item" onClick={handleViewFile} role="menuitem" title="Open the diagram's file in a text editor">
                  <span className="toolbar__glyph" aria-hidden="true"><IconFile /></span> Open file
                </button>
                <button className="toolbar__dropdown-item" onClick={handleSendFeedback} role="menuitem">
                  <span className="toolbar__glyph" aria-hidden="true"><IconFeedback /></span> Send feedback
                </button>
              </div>
            )}
          </div>
        </div>
      </Panel>
    </>
  );
}
