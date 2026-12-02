/**
 * Graph transformer — converts a DisplaySubjectArea into React Flow nodes and edges.
 *
 * This is a pure function with no side effects, making it easy to unit test.
 * It handles:
 *   1. Mapping each DisplayTable → TableFlowNode (with position + columns)
 *   2. Mapping each DisplayRelationship → FkFlowEdge (with handle side selection)
 *   3. Selecting optimal handle sides based on relative node positions
 *   4. Injecting discrepancy data and ghost nodes/edges when a comparison report is active
 */

import type {
  DisplaySubjectArea,
  DisplayTable,
  LayerConfig,
  Meta,
  Rationale,
} from '@erd-studio/core';
import type {
  DiscrepancyReport,
  TableDiscrepancy,
} from '@erd-studio/core';
import type {
  TableFlowNode,
  FkFlowEdge,
  AnnotationFlowNode,
  AnnotationFlowEdge,
  ColumnDisplay,
} from '../types/graph';
import { DEFAULT_TABLE_SUBTITLE, RATIONALE_FIELD_KEYS, normaliseTableSubtitle } from '@erd-studio/core';
import { resolveNodeDimensions } from './nodeSizing';
import type { ColumnFilter, TableDetail } from './tableDetail';
import { tableSubtitleText } from './tableSubtitle';
import { columnPairs, foldComposites, relationshipDisplayKey, relationshipEdgeId } from './relationshipDisplayKey';
import { computeTableLabels, headerName } from './modelLabels';
import { isSingleLayerProject } from './layerCues';
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TransformResult {
  nodes: (TableFlowNode | AnnotationFlowNode)[];
  edges: (FkFlowEdge | AnnotationFlowEdge)[];
}

/** Width/height of a rendered node, in canvas pixels. */
export interface NodeDimensions {
  width: number;
  height: number;
}

/** Optional parameters for discrepancy overlay rendering. */
export interface TransformOptions {
  /** Active cross-stage discrepancy report (e.g., physical vs logical). */
  discrepancyReport?: DiscrepancyReport;
  /**
   * Measured node sizes (keyed by node id) from the current React Flow state.
   * Used to pick edge handle sides from node centres rather than top-left
   * corners. Nodes without an entry fall back to an estimate.
   */
  nodeDimensions?: ReadonlyMap<string, NodeDimensions>;
  /** Column expansion state per model — sharpens the height estimate fallback. */
  isExpanded?: (modelName: string) => boolean;
  /** The diagram's table detail level, for the same size estimate. Absent: no level. */
  tableDetail?: TableDetail;
  /** Which columns the `keys` level shows, for the size estimate; absent is the three key kinds. */
  columnFilter?: ColumnFilter;
  /**
   * What the line under each table's name shows: `field:<key>`,
   * `description` or `none` (core's `tableSubtitle.ts`). Absent, or anything
   * else: the grain, as before the choice existed.
   */
  tableSubtitle?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Default position for models without a saved position in viewConfig. */
const DEFAULT_POSITION = { x: 0, y: 0 };

const hasMeta = (meta: Meta | undefined): meta is Meta => !!meta && Object.keys(meta).length > 0;

/** Whether any rationale-home field (every catalogue text field, retired ones included) has text. */
const hasRationaleText = (rationale: Rationale | undefined): boolean =>
  !!rationale && RATIONALE_FIELD_KEYS.some((key) => {
    const text = (rationale as Record<string, unknown>)[key];
    return typeof text === 'string' && text.trim() !== '';
  });

/**
 * Convert a DisplayTable's columns to ColumnDisplay[].
 * Sort by key priority (PK → NK → FK → non-key).
 */
function mapColumns(model: DisplayTable): ColumnDisplay[] {
  const mapped = model.columns.map((col) => ({
    name: col.name,
    dataType: col.dataType,
    ...(col.description ? { description: col.description } : {}),
    isPrimaryKey: col.isPrimaryKey,
    isForeignKey: col.isForeignKey,
    isNaturalKey: col.isNaturalKey,
    ...(col.scdType != null ? { scdType: col.scdType } : {}),
    ...(col.additiveType ? { additiveType: col.additiveType } : {}),
    ...(hasMeta(col.meta) ? { meta: col.meta } : {}),
    ...(col.dbtKey ? { dbtKey: col.dbtKey } : {}),
  }));
  return mapped;
}

// ---------------------------------------------------------------------------
// Handle side selection
// ---------------------------------------------------------------------------

type Side = 'top' | 'right' | 'bottom' | 'left';

/** A node's top-left position plus its rendered size. */
export interface NodeRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Default annotation size when the note has not been resized (matches CSS min-width/height). */
const DEFAULT_ANNOTATION_WIDTH = 160;
const DEFAULT_ANNOTATION_HEIGHT = 80;

/**
 * Choose which side of each node to connect, minimising visual bends.
 *
 * Compares the relative position of the source and target node *centres*
 * and picks the axis (horizontal or vertical) with the greater distance.
 * On that axis, the source connects on the side facing the target and vice
 * versa. Centres (not top-left corners) matter because a tall node next to a
 * short one would otherwise route its edge out of the wrong side.
 */
export function pickHandleSides(
  source: NodeRect,
  target: NodeRect,
): { sourceSide: Side; targetSide: Side } {
  const dx = (target.x + target.width / 2) - (source.x + source.width / 2);
  const dy = (target.y + target.height / 2) - (source.y + source.height / 2);

  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { sourceSide: 'right', targetSide: 'left' }
      : { sourceSide: 'left', targetSide: 'right' };
  } else {
    return dy >= 0
      ? { sourceSide: 'bottom', targetSide: 'top' }
      : { sourceSide: 'top', targetSide: 'bottom' };
  }
}

// ---------------------------------------------------------------------------
// Main transformer
// ---------------------------------------------------------------------------

/**
 * How many sample rows a table holds (its `records` block, `totalRows`
 * counting those past the read limit), or 0 when it has none to show.
 */
function sampleRowCountOf(model: DisplayTable): number {
  const data = model.sampleData;
  if (!data || !Array.isArray(data.rows) || data.rows.length === 0) return 0;
  return Math.max(data.rows.length, typeof data.totalRows === 'number' ? data.totalRows : 0);
}

/**
 * Convert a DisplaySubjectArea into React Flow nodes and edges.
 *
 * @param domain — the display domain from extension host
 * @param options — optional discrepancy report and ghost positions
 * @returns nodes and edges ready for React Flow's `<ReactFlow>` component
 */
export function transformSubjectArea(
  domain: DisplaySubjectArea,
  options?: TransformOptions,
): TransformResult {
  const { models, relationships, viewConfig, layer, stage, layerConfig, readOnly } = domain;
  const positions = viewConfig.positions ?? {};

  // Build discrepancy lookup if report is active
  const discrepancyMap = new Map<string, TableDiscrepancy>();
  if (options?.discrepancyReport) {
    for (const md of options.discrepancyReport.models) {
      discrepancyMap.set(md.name, md);
    }
  }

  // Build a map of model name → position for edge handle selection.
  const positionMap = new Map<string, { x: number; y: number }>();
  for (const model of models) {
    positionMap.set(model.name, positions[model.name] ?? DEFAULT_POSITION);
  }

  // Node id → rendered size (measured when known, else estimated) so handle
  // sides are chosen from node centres.
  const dimensionMap = new Map<string, NodeDimensions>();
  const rectOf = (id: string): NodeRect => {
    const pos = positionMap.get(id) ?? DEFAULT_POSITION;
    const dims = dimensionMap.get(id) ?? { width: 0, height: 0 };
    return { x: pos.x, y: pos.y, width: dims.width, height: dims.height };
  };
  const dimensionsFor = (id: string, data: TableFlowNode['data']): NodeDimensions =>
    options?.nodeDimensions?.get(id)
      ?? resolveNodeDimensions({
        data: {
          ...data,
          isExpanded: options?.isExpanded?.(id) ?? false,
          ...(options?.tableDetail ? { tableDetail: options.tableDetail } : {}),
          ...(options?.columnFilter ? { columnFilter: options.columnFilter } : {}),
        },
        measured: undefined,
      });

  // --- Nodes ---------------------------------------------------------------

  const labels = computeTableLabels(models);
  // One layer in the project: the per-table layer badge and strip are left off.
  const singleLayer = isSingleLayerProject(domain);
  const layerConfigOf = (id: string): LayerConfig | undefined =>
    domain.layerConfigs?.find((l) => l.id === id) ?? (id === layer ? layerConfig : undefined);
  // The schema prefix, on every stage, whenever the schema is not the
  // badge's layer (the table's own, else the diagram's).
  const shownSchemaOf = (model: DisplayTable): string | undefined =>
    model.schema && model.schema.toLowerCase() !== (model.layer ?? layer ?? '').toLowerCase() ? model.schema : undefined;
  // One of two same-named tables (`bqs.addresse`) prints its own name after
  // its schema prefix. Two whose files declare one schema (a copied schema
  // folder) would then read alike, so those keep their diagram names.
  const ownNameOf = (model: DisplayTable): string | undefined =>
    model.tableName && model.tableName !== model.name ? model.tableName : undefined;
  const headerKey = (model: DisplayTable): string => {
    const shownSchema = shownSchemaOf(model);
    return `${shownSchema ? `${shownSchema}.` : ''}${headerName({ modelName: model.name, tableName: ownNameOf(model), shownSchema })}`.toLowerCase();
  };
  const headerCounts = new Map<string, number>();
  for (const model of models) {
    if (ownNameOf(model)) headerCounts.set(headerKey(model), (headerCounts.get(headerKey(model)) ?? 0) + 1);
  }
  const headerOwnName = (model: DisplayTable): string | undefined =>
    ownNameOf(model) && headerCounts.get(headerKey(model)) === 1 ? ownNameOf(model) : undefined;
  // The line under each name, when the reader chose something other than the
  // grain: resolved once here, so the node, its height estimate and the
  // legend all read the same text. For the grain nothing is added, and every
  // node is what it was before the choice existed.
  const tableSubtitle = normaliseTableSubtitle(options?.tableSubtitle);
  const subtitleChosen = tableSubtitle !== DEFAULT_TABLE_SUBTITLE;
  const nodes: (TableFlowNode | AnnotationFlowNode)[] = models.map((model) => {
    const columns = mapColumns(model);
    const position = positionMap.get(model.name) ?? DEFAULT_POSITION;
    const disc = discrepancyMap.get(model.name);

    const node: TableFlowNode = {
      id: model.name,
      type: 'model' as const,
      position,
      data: {
        modelName: model.name,
        // One of two same-named tables (`bqs.addresse`): its own name, for the header.
        ...(headerOwnName(model) ? { tableName: headerOwnName(model) } : {}),
        ...(labels.has(model.name) ? { label: labels.get(model.name) } : {}),
        stage,
        layer,
        layerConfig,
        ...(model.schema ? { schema: model.schema } : {}),
        // A table's own layer (DBML storage): its badge and strip.
        ...(model.layer ? {
          tableLayer: model.layer,
          ...(layerConfigOf(model.layer) ? { tableLayerConfig: layerConfigOf(model.layer) } : {}),
          ...(model.layer !== layer ? { otherLayer: true as const } : {}),
        } : {}),
        ...(shownSchemaOf(model) ? { shownSchema: shownSchemaOf(model) } : {}),
        ...(singleLayer ? { singleLayer: true as const } : {}),
        // Compared with the table's own name: an alias equal to it says nothing new.
        ...(model.alias && model.alias.trim() && model.alias.trim().toLowerCase() !== (ownNameOf(model) ?? model.name).toLowerCase() ? { alias: model.alias.trim() } : {}),
        columns,
        isStub: domain.stubColumns?.includes(model.name) ?? false,
        ...(hasRationaleText(model.rationale) ? { hasRationale: true } : {}),
        ...(model.grain ? { grain: model.grain } : {}),
        ...(subtitleChosen ? { subtitle: tableSubtitleText(model, tableSubtitle, domain.fields) ?? null } : {}),
        ...(model.modelRole ? { modelRole: model.modelRole } : {}),
        ...(hasMeta(model.meta) ? { meta: model.meta } : {}),
        // A count only: the header icon's hover card reads the rows from the
        // store while it is open, so cell values never sit on 2,000 nodes.
        ...(stage === 'logical' && sampleRowCountOf(model) > 0 ? { sampleRowCount: sampleRowCountOf(model) } : {}),
        ...(readOnly ? { readOnly: true } : {}),
        // Strict `=== false`: logical models leave existsInProject undefined,
        // so `!model.existsInProject` would ghost the entire logical canvas.
        ...(model.existsInProject === false
          ? { isGhost: true, ghostReason: model.missingReason === 'disabled' ? ('disabled' as const) : ('not-in-project' as const) }
          : {}),
        // Built once per transform, like `columns` above — applyNodeOverlays
        // spreads `...data` and never recomputes it, so memoised nodes are
        // untouched. Never derive it inside an overlay pass.
        ...(model.provenance ? { provenance: model.provenance } : {}),
        ...(model.loadError ? { loadError: model.loadError } : {}),
        ...(model.loadWarning ? { loadWarning: model.loadWarning } : {}),
        ...(disc ? { discrepancy: disc } : {}),
        ...(disc && options?.discrepancyReport ? {
          discrepancySourceStage: options.discrepancyReport.sourceStage,
          discrepancyTargetStage: options.discrepancyReport.targetStage,
        } : {}),
      },
    };
    dimensionMap.set(model.name, dimensionsFor(model.name, node.data));
    return node;
  });

  // Ghost nodes for 'missing' models from discrepancy report.
  // Uses global positions map first, falls back to stacked row above canvas.
  if (options?.discrepancyReport) {
    let ghostIndex = 0;
    for (const md of options.discrepancyReport.models) {
      if (md.status === 'missing') {
        // The physical stage emits models that do not exist in the dbt project,
        // so the same name can already be on the canvas. Pushing a second node
        // with the same id gives React Flow duplicate ids and duplicate React
        // keys, and the positionMap.set below would overwrite the real node's
        // rect — every edge handle side is then computed against the wrong box.
        if (positionMap.has(md.name)) { continue; }
        const position = positions[md.name] ?? { x: 50 + ghostIndex * 260, y: -150 };
        ghostIndex++;
        positionMap.set(md.name, position);
        const ghost: TableFlowNode = {
          id: md.name,
          type: 'model' as const,
          position,
          data: {
            modelName: md.name,
            stage,
            layer,
            layerConfig,
            ...(singleLayer ? { singleLayer: true as const } : {}),
            columns: [],
            isStub: false,
            isGhost: true,
            ghostReason: 'missing-in-comparison' as const,
            readOnly: true,
            discrepancy: md,
            discrepancySourceStage: options.discrepancyReport.sourceStage,
            discrepancyTargetStage: options.discrepancyReport.targetStage,
          },
        };
        dimensionMap.set(md.name, dimensionsFor(md.name, ghost.data));
        nodes.push(ghost);
      }
    }
  }

  // --- Edges ---------------------------------------------------------------

  // Build relationship discrepancy lookup
  const relDiscrepancyMap = new Map<string, 'extra' | 'missing' | 'cardinality-mismatch'>();
  if (options?.discrepancyReport) {
    for (const rd of options.discrepancyReport.relationships) {
      if (rd.status !== 'matched') relDiscrepancyMap.set(relationshipDisplayKey(rd), rd.status);
    }
  }

  // Only include edges where both endpoints exist in the models/ghost nodes.
  const allNodeNames = new Set(positionMap.keys());

  // A composite foreign key is one line carrying its column pairs (#133 L2).
  const edges: (FkFlowEdge | AnnotationFlowEdge)[] = foldComposites(relationships)
    .filter((rel) => allNodeNames.has(rel.fromModel) && allNodeNames.has(rel.toModel))
    .map((rel) => {
      const isSelfLoop = rel.fromModel === rel.toModel;
      // Self-refs attach to top (source) and right (target) handles so the
      // FkEdge component can arc the path over the top-right corner.
      const { sourceSide, targetSide } = isSelfLoop
        ? { sourceSide: 'top' as Side, targetSide: 'right' as Side }
        : pickHandleSides(rectOf(rel.fromModel), rectOf(rel.toModel));

      const discStatus = relDiscrepancyMap.get(relationshipDisplayKey(rel));

      return {
        id: relationshipEdgeId(rel),
        type: 'fk' as const,
        source: rel.fromModel,
        target: rel.toModel,
        sourceHandle: `node-${sourceSide}-src`,
        targetHandle: `node-${targetSide}-tgt`,
        data: {
          fromModel: rel.fromModel,
          fromColumn: rel.fromColumn,
          toModel: rel.toModel,
          toColumn: rel.toColumn,
          cardinality: rel.cardinality,
          ...(rel.role ? { role: rel.role } : {}),
          ...(rel.pairs ? { pairs: rel.pairs, compositeKey: rel.compositeKey } : {}),
          ...(rel.keysContradict && !readOnly ? { keysContradict: true as const } : {}),
          stage,
          ...(readOnly ? { readOnly: true } : {}),
          ...(discStatus ? { discrepancyStatus: discStatus } : {}),
          ...(isSelfLoop ? { isSelfLoop: true } : {}),
        },
      };
    });

  // Ghost edges for 'missing' relationships from discrepancy report
  if (options?.discrepancyReport) {
    for (const rd of options.discrepancyReport.relationships) {
      if (rd.status === 'missing') {
        if (!positionMap.has(rd.fromModel) || !positionMap.has(rd.toModel)) continue;

        const isSelfLoop = rd.fromModel === rd.toModel;
        const { sourceSide, targetSide } = isSelfLoop
          ? { sourceSide: 'top' as Side, targetSide: 'right' as Side }
          : pickHandleSides(rectOf(rd.fromModel), rectOf(rd.toModel));
        // A missing composite is one ghost line too.
        const pairs = columnPairs(rd);
        const composite = pairs.length > 1 ? { pairs, ...(rd.compositeKey ? { compositeKey: rd.compositeKey } : {}) } : {};
        edges.push({
          id: `ghost-${relationshipEdgeId({ ...rd, pairs })}`,
          type: 'fk' as const,
          source: rd.fromModel,
          target: rd.toModel,
          sourceHandle: `node-${sourceSide}-src`,
          targetHandle: `node-${targetSide}-tgt`,
          data: {
            fromModel: rd.fromModel,
            fromColumn: rd.fromColumn,
            toModel: rd.toModel,
            toColumn: rd.toColumn,
            cardinality: rd.sourceCardinality ?? rd.targetCardinality ?? 'many-to-one',
            ...composite,
            stage,
            discrepancyStatus: 'missing',
            ...(isSelfLoop ? { isSelfLoop: true } : {}),
          },
        });
      }
    }
  }

  // Several self-loops on one node nest rather than cross (#133 L3): each
  // gets its place among that node's loops, by edge id, so it is stable.
  const loopsByNode = new Map<string, FkFlowEdge[]>();
  for (const edge of edges) {
    if (edge.type !== 'fk' || !(edge as FkFlowEdge).data?.isSelfLoop) continue;
    loopsByNode.set(edge.source, [...(loopsByNode.get(edge.source) ?? []), edge as FkFlowEdge]);
  }
  for (const loops of loopsByNode.values()) {
    [...loops].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .forEach((edge, loopIndex) => { edge.data = { ...edge.data!, loopIndex }; });
  }

  // --- Annotations ----------------------------------------------------------

  const annotations = domain.viewConfig.annotations ?? [];
  for (const ann of annotations) {
    const annNodeId = `annotation-${ann.id}`;
    nodes.push({
      id: annNodeId,
      type: 'annotation' as const,
      position: { x: ann.x, y: ann.y },
      data: {
        annotationId: ann.id,
        text: ann.text,
        color: ann.color ?? 'yellow',
        ...(ann.width != null ? { width: ann.width } : {}),
        ...(ann.height != null ? { height: ann.height } : {}),
        ...(ann.linkedModel ? { linkedModel: ann.linkedModel } : {}),
        ...(readOnly ? { readOnly: true } : {}),
      },
    } as AnnotationFlowNode);

    // Dashed edge to linked model (only if model exists in node set)
    if (ann.linkedModel && positionMap.has(ann.linkedModel)) {
      const annDims = options?.nodeDimensions?.get(annNodeId);
      const annRect: NodeRect = {
        x: ann.x,
        y: ann.y,
        width: annDims?.width ?? ann.width ?? DEFAULT_ANNOTATION_WIDTH,
        height: annDims?.height ?? ann.height ?? DEFAULT_ANNOTATION_HEIGHT,
      };
      const { sourceSide, targetSide } = pickHandleSides(annRect, rectOf(ann.linkedModel));
      edges.push({
        id: `ann-link-${ann.id}`,
        type: 'annotationLink' as const,
        source: annNodeId,
        target: ann.linkedModel,
        sourceHandle: `node-${sourceSide}-src`,
        targetHandle: `node-${targetSide}-tgt`,
        data: {
          annotationId: ann.id,
          targetModel: ann.linkedModel,
        },
      } as AnnotationFlowEdge);
    }
  }

  return { nodes, edges };
}
