/**
 * ContextMenu — what a right-click on the canvas offers: on a table, on one
 * of several selected tables (#389), on a relationship, on a note, and on
 * the empty canvas. A click on a relationship in the detail panel opens the
 * relationship's menu too.
 *
 * Every menu is a list of groups (`MenuEntry[][]`) drawn by one component;
 * the pure functions here decide the entries. Removing is always the last
 * group and happens at once: the host's toast offers Undo. Positioned at the
 * cursor and kept inside the editor; a press outside or Escape closes it.
 */

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useReactFlow } from '@xyflow/react';
import { useEditorStore } from '../../store/editorStore';
import { useVsCodeApi } from '../../hooks/useVsCodeApi';
import { useFitToScreen } from '../../hooks/useFitToScreen';
import type { FkEdgeData } from '@erd-studio/renderer/editor';
import type { AnnotationColor, Cardinality } from '../../../src/types/semantic';
import type { WebviewMessage } from '../../../src/types/messages';
import { ADD_EXISTING_TABLES_LABEL } from '../../../src/types/canvasLabels';
import { CARDINALITY_NAMES, relationshipColumnsSentence, relationshipSentence } from '../../../src/types/relationshipWording';
import { ADD_TABLES_LIMIT, ANNOTATION_COLORS, addTablesMessage, relatedTablesToAdd, swapCardinality } from '@erd-studio/renderer/editor';
import { contextMenuSelection, removableSelectedTables } from '../../lib/canvasSelection';
import './ContextMenu.css';

/** Padding from viewport edge when repositioning. */
const VIEWPORT_PADDING = 8;

const CARDINALITIES: readonly Cardinality[] = ['many-to-one', 'one-to-one', 'one-to-many', 'many-to-many'];

// ---------------------------------------------------------------------------
// What each menu offers (pure)
// ---------------------------------------------------------------------------

/** One row of a menu. `keys` is the shortcut shown at its right. */
export interface MenuEntry<Id extends string = string> {
  id: Id;
  label: string;
  title?: string;
  keys?: string;
  danger?: true;
  disabled?: true;
}

export type TableAction =
  | 'rename' | 'editColumns' | 'newRelationship'
  | 'addRelatedTables' | 'showTableOnOtherDiagrams' | 'revealTableInLibrary'
  | 'openModelFile' | 'copyTablePath' | 'moveTable'
  | 'removeModel';

/** The Add Related Tables item's label: how many tables it adds (at most `ADD_TABLES_LIMIT` in one go). */
export function addRelatedTablesLabel(count: number): string {
  return count > ADD_TABLES_LIMIT
    ? `Add Related Tables (${ADD_TABLES_LIMIT} of ${count})`
    : `Add Related Tables (${count})`;
}

/**
 * A table's menu: change it, find it and what it relates to, its file, then
 * Remove. A read-only canvas (the physical stage) keeps only what writes
 * nothing. Add Related Tables is there when the table has related tables off
 * this diagram (`related`, a count of tables, not relationships; #365), and
 * Move Table… for a DBML table (one with a layer of its own).
 */
export function tableMenu(options: { readOnly: boolean; dbml: boolean; related?: number }): MenuEntry<TableAction>[][] {
  const { readOnly, dbml, related = 0 } = options;
  const find: MenuEntry<TableAction>[] = [
    { id: 'showTableOnOtherDiagrams', label: 'Show on Other Diagrams…', title: 'Open another diagram that shows this table' },
    { id: 'revealTableInLibrary', label: 'Reveal in Table Library', title: 'Select the table in the sidebar' },
  ];
  const file: MenuEntry<TableAction>[] = [
    { id: 'openModelFile', label: 'Open Table File', title: "Open the table's file" },
    { id: 'copyTablePath', label: 'Copy Path', title: "Copy the path of the table's file" },
  ];
  if (readOnly) return [find, file];
  if (related > 0) {
    find.unshift({
      id: 'addRelatedTables',
      label: addRelatedTablesLabel(related),
      title: related === 1
        ? 'Add the table this one has a relationship with to this diagram'
        : 'Add every table this one has a relationship with (either way) to this diagram',
    });
  }
  if (dbml) file.push({ id: 'moveTable', label: 'Move Table…', title: 'Move the table to another layer or schema folder' });
  return [
    [
      { id: 'rename', label: 'Rename…', title: 'Rename the table on every diagram that shows it' },
      { id: 'editColumns', label: 'Edit Columns', title: "Open the table's columns in the details panel" },
      { id: 'newRelationship', label: 'New Relationship…', title: 'Join this table to another' },
    ],
    find,
    file,
    [{ id: 'removeModel', label: 'Remove from Diagram', title: 'Remove this table from this diagram. Its file stays in the Table Library.', keys: 'Delete', danger: true }],
  ];
}

/** The header of the menu for several selected tables (#389). */
export function selectionMenuTitle(count: number): string {
  return `${count} tables selected`;
}

/** Its one item. */
export function removeSelectionLabel(count: number): string {
  return `Remove ${count} Tables from Diagram`;
}

export type CanvasAction = 'newTable' | 'addExisting' | 'newRelationship' | 'newNote' | 'autoLayout' | 'fit' | 'selectTables';

/** The empty canvas's menu: what can be added here, then how the diagram is laid out and seen. */
export function canvasMenu(options: { readOnly: boolean; tables: number }): MenuEntry<CanvasAction>[][] {
  const empty = options.tables === 0 ? { disabled: true as const } : {};
  const view: MenuEntry<CanvasAction>[] = [
    { id: 'autoLayout', label: 'Auto Layout', keys: 'Shift+L', ...empty },
    { id: 'fit', label: 'Fit to Screen', ...empty },
  ];
  if (options.readOnly) return [view];
  return [
    [
      { id: 'newTable', label: 'New Table' },
      { id: 'addExisting', label: `${ADD_EXISTING_TABLES_LABEL}…` },
      { id: 'newRelationship', label: 'New Relationship…', ...empty },
      { id: 'newNote', label: 'New Note', keys: 'Double-click' },
    ],
    [...view, { id: 'selectTables', label: 'Select Several Tables', title: 'Drag a box around the tables. Press V to move the canvas again.', keys: 'S', ...empty }],
  ];
}

// ---------------------------------------------------------------------------
// The menu itself
// ---------------------------------------------------------------------------

/**
 * The sheet at the cursor: kept inside the editor, closed by a press outside
 * or Escape, walked with the arrow keys. `children` are its rows.
 */
function MenuSheet({ x, y, label, header, children }: { x: number; y: number; label: string; header?: ReactNode; children: ReactNode }) {
  const closeContextMenu = useEditorStore((s) => s.closeContextMenu);
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);

  // After every render: Add Related Tables can arrive and the kinds can unfold while it is open.
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    const place = (from: number, size: number, room: number): number => {
      const start = from + size > room - VIEWPORT_PADDING ? from - size : from;
      return Math.max(VIEWPORT_PADDING, Math.min(start, room - size - VIEWPORT_PADDING));
    };
    const next = { x: place(x, rect.width, window.innerWidth), y: place(y, rect.height, window.innerHeight) };
    setAt((old) => (old && old.x === next.x && old.y === next.y ? old : next));
  });

  useEffect(() => {
    const onMouseDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) closeContextMenu();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        // Not on to the canvas shortcuts, which would clear the selection behind the menu.
        e.preventDefault();
        e.stopPropagation();
        closeContextMenu();
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const rows = [...(ref.current?.querySelectorAll<HTMLButtonElement>('button.context-menu__item:not(:disabled)') ?? [])];
      if (rows.length === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const current = rows.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.key === 'ArrowDown' ? current + 1 : (current === -1 ? rows.length : current) - 1;
      rows[(next + rows.length) % rows.length].focus();
    };
    // The capture phase: React Flow stops a press on the canvas from bubbling.
    window.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [closeContextMenu]);

  return (
    <div
      ref={ref}
      className="context-menu"
      style={{ left: at?.x ?? x, top: at?.y ?? y, visibility: at ? 'visible' : 'hidden' }}
      role="menu"
      aria-label={label}
      onContextMenu={(e) => e.preventDefault()}
    >
      {header}
      {children}
    </div>
  );
}

const MenuHeader = ({ title, detail }: { title: string; detail?: string }) => (
  <div className="context-menu__header">
    <span className="context-menu__title" title={title}>{title}</span>
    {detail && <span className="context-menu__detail" title={detail}>{detail}</span>}
  </div>
);

function MenuGroups<Id extends string>({ groups, onPick }: { groups: MenuEntry<Id>[][]; onPick: (id: Id) => void }) {
  return (
    <>
      {groups.map((group, i) => (
        <Fragment key={group[0].id}>
          {i > 0 && <div className="context-menu__divider" role="separator" />}
          {group.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={`context-menu__item${entry.danger ? ' context-menu__item--danger' : ''}`}
              role="menuitem"
              title={entry.title}
              disabled={entry.disabled}
              onClick={() => onPick(entry.id)}
              aria-label={entry.label}
            >
              <span className="context-menu__item-label">{entry.label}</span>
              {entry.keys && <kbd className="context-menu__keys">{entry.keys}</kbd>}
            </button>
          ))}
        </Fragment>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// One component per thing right-clicked
// ---------------------------------------------------------------------------

function TableMenu({ x, y, tableName }: { x: number; y: number; tableName: string }) {
  const vscode = useVsCodeApi();
  const closeContextMenu = useEditorStore((s) => s.closeContextMenu);
  const domain = useEditorStore((s) => s.domain);
  const canvasContext = useEditorStore((s) => s.canvasContext);
  const nodes = useEditorStore((s) => s.nodes);
  const selectNode = useEditorStore((s) => s.selectNode);
  const openPanelFor = useEditorStore((s) => s.openPanelFor);
  const openFkDialogWithPrefill = useEditorStore((s) => s.openFkDialogWithPrefill);
  const readOnly = domain?.readOnly ?? false;
  // Right-clicking one of several selected tables acts on all of them (#389).
  const selection = useMemo(
    () => (domain && !readOnly ? contextMenuSelection(removableSelectedTables(nodes, domain.models.map((m) => m.name)), tableName) : []),
    [domain, readOnly, nodes, tableName],
  );
  // Related tables off the diagram (the host's context, logical stage only).
  const related = relatedTablesToAdd(canvasContext, domain, tableName);

  if (selection.length > 0) {
    const title = selectionMenuTitle(selection.length);
    return (
      <MenuSheet x={x} y={y} label={`${title} actions`} header={<MenuHeader title={title} />}>
        <MenuGroups
          groups={[[{
            id: 'remove', label: removeSelectionLabel(selection.length), keys: 'Delete', danger: true,
            title: 'Remove the selected tables from this diagram. Their files stay in the Table Library.',
          }]]}
          onPick={() => {
            // The same message as the Delete key: one edit, one undo step.
            vscode.postMessage({ type: 'removeModels', payload: { modelNames: selection } });
            selectNode(null);
            closeContextMenu();
          }}
        />
      </MenuSheet>
    );
  }

  const pick = (action: TableAction) => {
    closeContextMenu();
    switch (action) {
      case 'rename': return openPanelFor(tableName, 'rename');
      case 'editColumns': return openPanelFor(tableName, 'columns');
      case 'newRelationship': return openFkDialogWithPrefill({ fromModel: tableName, fromColumn: '', toModel: '' });
      case 'addRelatedTables': {
        // The same message as the detail panel's "Add all related": one edit, one undo step.
        const message = addTablesMessage(related);
        if (message) vscode.postMessage(message);
        return;
      }
      case 'removeModel':
        if (useEditorStore.getState().selectedNode === tableName) selectNode(null);
    }
    vscode.postMessage({ type: action, payload: { modelName: tableName } } as WebviewMessage);
  };

  return (
    <MenuSheet x={x} y={y} label={`${tableName} actions`} header={<MenuHeader title={tableName} />}>
      <MenuGroups
        // Move Table moves DBML table files: only a table with a layer of its own has one.
        groups={tableMenu({ readOnly, dbml: domain?.models.find((m) => m.name === tableName)?.layer !== undefined, related: related.length })}
        onPick={pick}
      />
    </MenuSheet>
  );
}

function CanvasMenu({ x, y }: { x: number; y: number }) {
  const vscode = useVsCodeApi();
  const { screenToFlowPosition } = useReactFlow();
  const fit = useFitToScreen();
  const domain = useEditorStore((s) => s.domain);

  const pick = (action: CanvasAction) => {
    const s = useEditorStore.getState();
    s.closeContextMenu();
    switch (action) {
      case 'newTable': return s.setNewModelDialogOpen(true);
      case 'addExisting': return s.setAddExistingModelDialogOpen(true);
      case 'newRelationship': return s.setNewFkDialogOpen(true);
      case 'newNote': {
        // Where the right-click was, as a double-click puts it.
        const at = screenToFlowPosition({ x, y });
        const id = crypto.randomUUID();
        vscode.postMessage({ type: 'addAnnotation', payload: { id, text: '', x: Math.round(at.x), y: Math.round(at.y) } });
        return s.setEditingAnnotationId(id);
      }
      case 'autoLayout': return s.triggerAutoLayout();
      case 'fit': return fit();
      case 'selectTables': return s.setCanvasMode('select');
    }
  };

  return (
    <MenuSheet x={x} y={y} label="Canvas actions">
      <MenuGroups groups={canvasMenu({ readOnly: domain?.readOnly ?? false, tables: domain?.models.length ?? 0 })} onPick={pick} />
    </MenuSheet>
  );
}

function RelationshipMenu({ x, y, edge }: { x: number; y: number; edge: FkEdgeData }) {
  const vscode = useVsCodeApi();
  const closeContextMenu = useEditorStore((s) => s.closeContextMenu);
  const openFkDialogForEdit = useEditorStore((s) => s.openFkDialogForEdit);
  const readOnly = useEditorStore((s) => s.domain?.readOnly ?? false);
  const [kindsOpen, setKindsOpen] = useState(false);

  // A ghost line exists only in the stage compared against: nothing here to edit.
  const isGhost = edge.discrepancyStatus === 'missing';
  const { fromModel, fromColumn, toModel, toColumn, cardinality, role, pairs } = edge;
  const ends = { fromModel, fromColumn, toModel, toColumn };
  const post = (message: WebviewMessage) => {
    vscode.postMessage(message);
    closeContextMenu();
  };

  return (
    <MenuSheet
      x={x}
      y={y}
      label="Relationship actions"
      header={<MenuHeader title={relationshipSentence(edge)} detail={relationshipColumnsSentence(edge)} />}
    >
      {isGhost && <div className="context-menu__ghost-hint">Only in the other stage. Use Sync to add it here.</div>}
      {!readOnly && !isGhost && (
        <>
          <div className="context-menu__divider" role="separator" />
          <button
            type="button"
            className="context-menu__item"
            role="menuitem"
            onClick={() => {
              openFkDialogForEdit({
                ...ends,
                cardinality,
                ...(role ? { role } : {}),
                // A composite foreign key opens with all its pairs (#133 L2).
                ...(pairs && pairs.length > 1 ? { pairs: pairs.map((p) => ({ ...p })) } : {}),
              });
              closeContextMenu();
            }}
          >
            Edit Relationship…
          </button>
          <button
            type="button"
            className="context-menu__item"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={kindsOpen}
            onClick={() => setKindsOpen((open) => !open)}
          >
            Change Kind…
          </button>
          {kindsOpen && (
            <div className="context-menu__kinds" role="group" aria-label="Kind">
              {CARDINALITIES.map((kind) => (
                <button
                  key={kind}
                  type="button"
                  className={`context-menu__item context-menu__kind${kind === cardinality ? ' context-menu__kind--current' : ''}`}
                  role="menuitemradio"
                  aria-checked={kind === cardinality}
                  title={relationshipSentence({ ...ends, cardinality: kind })}
                  onClick={() => (kind === cardinality ? closeContextMenu() : post({ type: 'updateRelationship', payload: { ...ends, cardinality: kind } }))}
                >
                  {CARDINALITY_NAMES[kind]}
                </button>
              ))}
            </div>
          )}
          {swapCardinality(cardinality) !== cardinality && (
            <button
              type="button"
              className="context-menu__item"
              role="menuitem"
              title={`Make it: ${relationshipSentence({ ...ends, cardinality: swapCardinality(cardinality) })}`}
              onClick={() => post({ type: 'updateRelationship', payload: { ...ends, cardinality: swapCardinality(cardinality) } })}
            >
              Swap Direction
            </button>
          )}
          <div className="context-menu__divider" role="separator" />
          <MenuGroups
            groups={[[{ id: 'remove', label: 'Remove Relationship', keys: 'Delete', danger: true }]]}
            onPick={() => post({ type: 'removeRelationship', payload: ends })}
          />
        </>
      )}
    </MenuSheet>
  );
}

function NoteMenu({ x, y, annotationId }: { x: number; y: number; annotationId: string }) {
  const vscode = useVsCodeApi();
  const closeContextMenu = useEditorStore((s) => s.closeContextMenu);
  const domain = useEditorStore((s) => s.domain);
  const isReadOnly = domain?.readOnly ?? false;
  const annotation = domain?.viewConfig.annotations?.find((a) => a.id === annotationId);
  const isLinked = !!annotation?.linkedModel;

  const update = (change: { color: AnnotationColor } | { linkedModel: string | null }) => {
    vscode.postMessage({ type: 'updateAnnotation', payload: { id: annotationId, ...change } });
    closeContextMenu();
  };
  const handleColorChange = (color: AnnotationColor) => update({ color });
  const handleLinkModel = (linkedModel: string) => update({ linkedModel });
  const handleUnlink = () => update({ linkedModel: null });

  return (
    <MenuSheet x={x} y={y} label="Note actions" header={<MenuHeader title="Note" />}>
      {!isReadOnly && (
        <>
          <div className="context-menu__info">
            {/* Colour picker */}
            <div className="context-menu__row">
              <span className="context-menu__label">Color</span>
              <div className="context-menu__color-swatches">
                {ANNOTATION_COLORS.map((opt) => (
                  <button
                    key={opt.value}
                    className="context-menu__color-swatch"
                    style={{ backgroundColor: opt.swatch }}
                    title={opt.label}
                    onClick={() => handleColorChange(opt.value)}
                    aria-label={`Set color to ${opt.label}`}
                  />
                ))}
              </div>
            </div>

            {/* Link to model */}
            {domain && domain.models.length > 0 && (
              <div className="context-menu__row">
                <span className="context-menu__label">Link to</span>
                <select
                  className="context-menu__link-select"
                  value={annotation?.linkedModel ?? ''}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (val) handleLinkModel(val);
                    else handleUnlink();
                  }}
                >
                  <option value="">None</option>
                  {domain.models.map((m) => (
                    <option key={m.name} value={m.name}>{m.name}</option>
                  ))}
                </select>
              </div>
            )}

            {/* Unlink shortcut when linked */}
            {isLinked && (
              <div className="context-menu__row">
                <button
                  className="context-menu__edit-link"
                  onClick={handleUnlink}
                  role="menuitem"
                >
                  Unlink from {annotation?.linkedModel}
                </button>
              </div>
            )}
          </div>
          <div className="context-menu__divider" role="separator" />
          <MenuGroups
            groups={[[{ id: 'remove', label: 'Remove Note', keys: 'Delete', danger: true }]]}
            onPick={() => {
              vscode.postMessage({ type: 'removeAnnotation', payload: { id: annotationId } });
              closeContextMenu();
            }}
          />
        </>
      )}
    </MenuSheet>
  );
}

export function ContextMenu() {
  const menu = useEditorStore((s) => s.contextMenu);
  if (!menu) return null;
  // Keyed by where it opened, so a second right-click starts a fresh menu.
  const key = `${menu.type}:${menu.x}:${menu.y}`;
  switch (menu.type) {
    case 'node': return <TableMenu key={key} x={menu.x} y={menu.y} tableName={menu.modelName} />;
    case 'edge': return <RelationshipMenu key={key} x={menu.x} y={menu.y} edge={menu.data} />;
    case 'annotation': return <NoteMenu key={key} x={menu.x} y={menu.y} annotationId={menu.annotationId} />;
    case 'canvas': return <CanvasMenu key={key} x={menu.x} y={menu.y} />;
  }
}
