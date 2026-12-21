/**
 * DiscrepancyPanel — collapsible summary of cross-stage differences.
 *
 * Shows when the discrepancy overlay is active. Displays summary counts
 * and a per-model breakdown. Clicking a model entry navigates to it on
 * the canvas (pan + zoom + select + open detail panel).
 *
 * Uses stage-anchored labeling: instead of "extra" / "missing", the panel
 * says "Only in Logical" / "Only in Physical" (or vice versa) so users
 * always know which stage each item belongs to.
 *
 * When sync mode is active, this panel hides and SyncMergeModal takes over.
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Panel, useReactFlow } from '@xyflow/react';
import { useEditorStore } from '../../store/editorStore';
import { useVsCodeApi } from '../../hooks/useVsCodeApi';
import { STAGE_HEX } from '@erd-studio/renderer/editor';
import { stageName } from '../../lib/stageUtils';
import { StalenessWarning } from './SyncControls';
import {
  DISC_PANEL_MAX_WIDTH_PX,
  compareFocusRightInset,
  fitViewPadding,
  fitsBesideDetail,
  measureTopInsetFrom,
} from '../../lib/fitViewPadding';
import type { TableDiscrepancy, RelationshipDiscrepancy } from '../../../src/types/discrepancy';
import type { WebviewMessage } from '../../hooks/useMessageBus';
import './DiscrepancyPanel.css';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Shown in place of a data type the stage does not declare. */
const NO_TYPE = '(none)';

/**
 * Colour for one stage's type in a two-stage detail row: the stage colour when
 * there is a type, dim when the stage declares none — so an `undeclared` row
 * reads as "nothing on record here", not as a second competing value.
 */
function typeColor(dataType: string | undefined, stage: string): string {
  if (!dataType) return 'var(--dim-fg)';
  return STAGE_HEX[stage] ?? 'inherit';
}

/**
 * Map a discrepancy status to a user-friendly, stage-anchored label.
 *
 * "extra" → "Only in {source}" (exists in current stage, not in comparison)
 * "missing" → "Only in {target}" (exists in comparison, not in current)
 */
function statusLabel(status: string, sourceStage: string, targetStage: string): string {
  switch (status) {
    case 'extra': return `Only in ${stageName(sourceStage)}`;
    case 'missing': return `Only in ${stageName(targetStage)}`;
    case 'type-mismatch': return 'type mismatch';
    case 'undeclared': return 'type not declared';
    case 'cardinality-mismatch': return 'cardinality mismatch';
    default: return status;
  }
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

interface TableEntryProps {
  model: TableDiscrepancy;
  sourceStage: string;
  targetStage: string;
  onNavigate: (modelName: string) => void;
}

function TableEntry({ model, sourceStage, targetStage, onNavigate }: TableEntryProps) {
  const issues = model.columns.filter((c) => c.status !== 'matched');
  const hasIssues = issues.length > 0 || model.status !== 'matched';

  if (!hasIssues) return null;

  // A table both stages have is only listed for its columns: say how many differ, never "matched".
  const inBoth = model.status === 'matched';
  const modelStatusLabel = inBoth
    ? `${issues.length} difference${issues.length === 1 ? '' : 's'}`
    : statusLabel(model.status, sourceStage, targetStage);

  return (
    <div className="disc-panel__model">
      <button
        className="disc-panel__model-header"
        onClick={() => onNavigate(model.name)}
        title={`Navigate to ${model.name}`}
      >
        <span className={`disc-panel__model-status disc-panel__model-status--${inBoth ? 'differs' : model.status}`} />
        <span className="disc-panel__model-name">{model.name}</span>
        <span className="disc-panel__model-label">{modelStatusLabel}</span>
      </button>
      {issues.length > 0 && (
        <div className="disc-panel__columns">
          {issues.map((col) => (
            <div key={col.name} className="disc-panel__column">
              <span className={`disc-panel__col-indicator disc-panel__col-indicator--${col.status}`} />
              <span className="disc-panel__col-name">{col.name}</span>
              {col.status === 'type-mismatch' || col.status === 'undeclared' ? (
                // `undeclared` uses the same two-stage detail as a mismatch so the
                // user sees which side has nothing on record, not a bare word.
                <span className={`disc-panel__col-detail disc-panel__col-detail--${col.status === 'undeclared' ? 'undeclared' : 'mismatch'}`}>
                  <span className="disc-panel__col-stage-type" style={{ color: typeColor(col.sourceDataType, sourceStage) }}>
                    {stageName(sourceStage).toLowerCase()}: {col.sourceDataType || NO_TYPE}
                  </span>
                  <span className="disc-panel__col-stage-type" style={{ color: typeColor(col.targetDataType, targetStage) }}>
                    {stageName(targetStage).toLowerCase()}: {col.targetDataType || NO_TYPE}
                  </span>
                </span>
              ) : (
                <span className="disc-panel__col-detail">
                  {statusLabel(col.status, sourceStage, targetStage)}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface RelationshipEntryProps {
  rel: RelationshipDiscrepancy;
  sourceStage: string;
  targetStage: string;
  onNavigate: (modelName: string) => void;
}

function RelationshipEntry({ rel, sourceStage, targetStage, onNavigate }: RelationshipEntryProps) {
  // A composite foreign key dbt does not declare as one (#133 L2) is
  // informational: nothing in the logical model is wrong.
  const advisory = rel.status === 'extra' && rel.composite === true;
  const statusClass = advisory ? 'advisory' : rel.status === 'cardinality-mismatch' ? 'mismatch' : rel.status;
  const relStatusLabel = advisory ? 'informational' : statusLabel(rel.status, sourceStage, targetStage);
  const pairs = rel.pairs && rel.pairs.length > 1 ? rel.pairs : null;

  return (
    <div className={`disc-panel__model${advisory ? ' disc-panel__model--advisory' : ''}`}>
      <button
        className="disc-panel__model-header"
        onClick={() => onNavigate(rel.fromModel)}
        title={`Navigate to ${rel.fromModel}`}
      >
        <span className={`disc-panel__model-status disc-panel__model-status--${statusClass}`} />
        <span className="disc-panel__model-name">
          {pairs
            ? <>{rel.fromModel}.({pairs.map((p) => p.fromColumn).join(', ')}) &rarr; {rel.toModel}.({pairs.map((p) => p.toColumn).join(', ')})</>
            : <>{rel.fromModel}.{rel.fromColumn} &rarr; {rel.toModel}.{rel.toColumn}</>}
        </span>
        <span className="disc-panel__model-label">{relStatusLabel}</span>
      </button>
      {advisory && (
        <div className="disc-panel__advisory-note">
          dbt declares no composite foreign key for this — informational
        </div>
      )}
      {rel.status === 'cardinality-mismatch' && rel.sourceCardinality && rel.targetCardinality && (
        <div className="disc-panel__columns">
          <div className="disc-panel__column">
            <span className="disc-panel__col-indicator disc-panel__col-indicator--type-mismatch" />
            <span className="disc-panel__col-detail disc-panel__col-detail--mismatch">
              <span className="disc-panel__col-stage-type" style={{ color: STAGE_HEX[sourceStage] ?? 'inherit' }}>
                {stageName(sourceStage).toLowerCase()}: {rel.sourceCardinality}
              </span>
              <span className="disc-panel__col-stage-type" style={{ color: STAGE_HEX[targetStage] ?? 'inherit' }}>
                {stageName(targetStage).toLowerCase()}: {rel.targetCardinality}
              </span>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

/** The canvas's width in px (0 until measured), kept current as the editor is resized. */
function useFlowWidth(inside: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const flow = inside?.closest('.react-flow');
    if (!flow) return undefined;
    const measure = (): void => setWidth(flow.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(flow);
    return () => observer.disconnect();
  }, [inside]);
  return width;
}

export function DiscrepancyPanel() {
  const discrepancyVisible = useEditorStore((s) => s.discrepancyVisible);
  const discrepancyReport = useEditorStore((s) => s.discrepancyReport);
  const selectNode = useEditorStore((s) => s.selectNode);
  const setDetailPanelOpen = useEditorStore((s) => s.setDetailPanelOpen);
  // The Detail Panel shows (top-right) exactly when it is open on a table of
  // this diagram — the same test DetailPanel itself makes. While it shows,
  // this panel moves left of it instead of sitting underneath it.
  const detailPanelShown = useEditorStore(
    (s) => s.detailPanelOpen && !!s.selectedNode && !!s.domain?.models.some((m) => m.name === s.selectedNode),
  );
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [panelHeader, setPanelHeader] = useState<HTMLDivElement | null>(null);
  const headerRef = useCallback((el: HTMLDivElement | null) => { panelRef.current = el; setPanelHeader(el); }, []);
  // Beside the Detail Panel only on a canvas wide enough to keep room for
  // the table; on a narrower one this panel stays in its corner, as before.
  const flowWidth = useFlowWidth(panelHeader);
  const besideDetail = detailPanelShown && fitsBesideDetail(flowWidth);
  const setDiscrepancyVisible = useEditorStore((s) => s.setDiscrepancyVisible);
  const setDiscrepancyCompareStage = useEditorStore((s) => s.setDiscrepancyCompareStage);
  const setDiscrepancyReport = useEditorStore((s) => s.setDiscrepancyReport);
  const syncMode = useEditorStore((s) => s.syncMode);
  const setSyncMode = useEditorStore((s) => s.setSyncMode);
  const { fitView } = useReactFlow();
  const vscode = useVsCodeApi();

  // Derive data from report (safe even when null — hooks stay above the guard)
  const models = discrepancyReport?.models ?? [];
  const relationships = discrepancyReport?.relationships ?? [];
  const summary = discrepancyReport?.summary;

  const modelsWithIssues = useMemo(
    () => models.filter((m) => m.status !== 'matched' || m.columns.some((c) => c.status !== 'matched')),
    [models],
  );

  const relsWithIssues = useMemo(
    () => relationships.filter((r) => r.status !== 'matched'),
    [relationships],
  );

  const relIssueCount = relsWithIssues.length;

  const handleNavigate = useCallback(
    (modelName: string) => {
      selectNode(modelName);
      setDetailPanelOpen(true);
      // Zoom the table into the part of the canvas left uncovered: below the
      // toolbar, and left of the Detail Panel and this panel (beside it on a
      // wide canvas, under it on a narrow one), never squeezing the table
      // below a usable width (compareFocusRightInset).
      const panel = panelRef.current?.closest('.disc-panel') ?? null;
      const panelWidth = panel?.getBoundingClientRect().width || DISC_PANEL_MAX_WIDTH_PX;
      const flowNow = panel?.closest('.react-flow')?.getBoundingClientRect().width ?? 0;
      const rightInset = compareFocusRightInset(flowNow, panelWidth);
      fitView({
        nodes: [{ id: modelName }],
        duration: 300,
        padding: fitViewPadding(measureTopInsetFrom(panel), rightInset),
      });
    },
    [selectNode, setDetailPanelOpen, fitView],
  );

  const handleClose = useCallback(() => {
    setDiscrepancyVisible(false);
    setDiscrepancyCompareStage(null);
    setDiscrepancyReport(null);
    const message: WebviewMessage = {
      type: 'toggleDiscrepancy',
      payload: { enabled: false },
    };
    vscode.postMessage(message);
  }, [setDiscrepancyVisible, setDiscrepancyCompareStage, setDiscrepancyReport, vscode]);

  const handleToggleSyncMode = useCallback(() => {
    setSyncMode(!syncMode);
  }, [syncMode, setSyncMode]);

  // Guard: render nothing when overlay is inactive or sync mode active (modal takes over)
  if (!discrepancyVisible || !discrepancyReport || !summary || syncMode) return null;

  const { sourceStage, targetStage } = discrepancyReport;

  // Undeclared columns count as issues: they are listed below and they are
  // resolvable in sync mode (that is where "write data_type: into the yml"
  // lives), so leaving them out would show "All matched" over a list of rows
  // with no route to the sync modal.
  const totalIssues = summary.extraModels + summary.missingModels
    + summary.extraColumns + summary.missingColumns + summary.dataTypeMismatches
    + summary.undeclaredColumns + relIssueCount;

  return (
    <Panel
      position="bottom-right"
      className={`disc-panel${besideDetail ? ' disc-panel--beside-detail' : ''}`}
    >
      <div className="disc-panel__header" ref={headerRef}>
        <span className="disc-panel__title">
          <span className="disc-panel__stage-label" style={{ color: STAGE_HEX[sourceStage] ?? 'inherit' }}>
            {stageName(sourceStage)}
          </span>
          <span className="disc-panel__stage-annotation">(current)</span>
          <span className="disc-panel__stage-vs">vs</span>
          <span className="disc-panel__stage-label" style={{ color: STAGE_HEX[targetStage] ?? 'inherit' }}>
            {stageName(targetStage)}
          </span>
          <span className="disc-panel__stage-annotation">(target)</span>
        </span>
        {totalIssues === 0 && (
          <span className="disc-panel__all-match">All matched</span>
        )}
        {totalIssues > 0 && (
          <button
            className="disc-panel__sync-toggle"
            onClick={handleToggleSyncMode}
            title="Enter sync mode to reconcile differences"
          >
            ⊕ Sync
          </button>
        )}
        <button
          className="disc-panel__close"
          onClick={handleClose}
          title="Close comparison"
          aria-label="Close comparison"
        >
          &times;
        </button>
      </div>

      {/* Staleness warning */}
      <StalenessWarning />

      <div className="disc-panel__content">
        {/* Summary counts */}
        <div className="disc-panel__summary">
          <div className="disc-panel__stat">
            <span className="disc-panel__stat-value">{summary.matchedModels}</span>
            <span className="disc-panel__stat-label">tables in both</span>
          </div>
          {summary.extraModels > 0 && (
            <div className="disc-panel__stat disc-panel__stat--extra">
              <span className="disc-panel__stat-value">{summary.extraModels}</span>
              <span className="disc-panel__stat-label">{stageName(sourceStage)} only</span>
            </div>
          )}
          {summary.missingModels > 0 && (
            <div className="disc-panel__stat disc-panel__stat--missing">
              <span className="disc-panel__stat-value">{summary.missingModels}</span>
              <span className="disc-panel__stat-label">{stageName(targetStage)} only</span>
            </div>
          )}
          {summary.dataTypeMismatches > 0 && (
            <div className="disc-panel__stat disc-panel__stat--mismatch">
              <span className="disc-panel__stat-value">{summary.dataTypeMismatches}</span>
              <span className="disc-panel__stat-label">type diff{summary.dataTypeMismatches !== 1 ? 's' : ''}</span>
            </div>
          )}
          {summary.undeclaredColumns > 0 && (
            <div className="disc-panel__stat disc-panel__stat--undeclared">
              <span className="disc-panel__stat-value">{summary.undeclaredColumns}</span>
              <span className="disc-panel__stat-label">types missing</span>
            </div>
          )}
          {(summary.extraColumns > 0 || summary.missingColumns > 0) && (
            <div className="disc-panel__stat disc-panel__stat--cols">
              <span className="disc-panel__stat-value">
                {summary.extraColumns + summary.missingColumns}
              </span>
              <span className="disc-panel__stat-label">column diff{(summary.extraColumns + summary.missingColumns) !== 1 ? 's' : ''}</span>
            </div>
          )}
          {relIssueCount > 0 && (
            <div className="disc-panel__stat disc-panel__stat--mismatch">
              <span className="disc-panel__stat-value">{relIssueCount}</span>
              <span className="disc-panel__stat-label">relationship diff{relIssueCount !== 1 ? 's' : ''}</span>
            </div>
          )}
        </div>

        {/* Per-model breakdown */}
        {modelsWithIssues.length > 0 && (
          <div className="disc-panel__models">
            {modelsWithIssues.map((m) => (
              <TableEntry
                key={m.name}
                model={m}
                sourceStage={sourceStage}
                targetStage={targetStage}
                onNavigate={handleNavigate}
              />
            ))}
          </div>
        )}

        {/* Relationship issues */}
        {relsWithIssues.length > 0 && (
          <div className="disc-panel__models">
            <div className="disc-panel__section-label">Relationships</div>
            {relsWithIssues.map((r) => (
              <RelationshipEntry
                key={`${r.fromModel}.${r.fromColumn}-${r.toModel}.${r.toColumn}`}
                rel={r}
                sourceStage={sourceStage}
                targetStage={targetStage}
                onNavigate={handleNavigate}
              />
            ))}
          </div>
        )}
      </div>
    </Panel>
  );
}
