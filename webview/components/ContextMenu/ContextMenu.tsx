/**
 * ContextMenu — context menu for graph elements.
 *
 * Supports FK edges and model nodes. Right-clicking one of two or more
 * selected tables gives the selection's menu instead of the table's own
 * (#389): Remove N Tables from Diagram, one `removeModels`, one undo step.
 * Shows relationship details, cardinality editing, edit option, and delete option.
 * Positioned at cursor location, closes on click-outside or Escape.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useEditorStore } from '../../store/editorStore';
import { useVsCodeApi } from '../../hooks/useVsCodeApi';
import type { FkEdgeData } from '@erd-studio/renderer/editor';
import type { AnnotationColor, Cardinality } from '../../../src/types/semantic';
import type { FkDialogEditData } from '../../store/editorStore';
import type { WebviewMessage } from '../../../src/types/messages';
import { swapCardinality } from '@erd-studio/renderer/editor';
import { ANNOTATION_COLORS } from '@erd-studio/renderer/editor';
import { ADD_TABLES_LIMIT, addTablesMessage, relatedTablesToAdd } from '@erd-studio/renderer/editor';
import { CARDINALITY_NAMES } from '../../lib/relationshipDialog';
import { contextMenuSelection, removableSelectedTables } from '../../lib/canvasSelection';
import './ContextMenu.css';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Padding from viewport edge when repositioning. */
const VIEWPORT_PADDING = 8;

/** All supported cardinality types with display labels. */
const CARDINALITY_OPTIONS: { value: Cardinality; label: string }[] = (
  ['many-to-one', 'one-to-one', 'one-to-many', 'many-to-many'] as const
).map((value) => ({ value, label: CARDINALITY_NAMES[value] }));

/**
 * One item of a table's context menu: the message it posts with
 * `{ modelName }`, except `addRelatedTables`, which posts
 * `addExistingModel(s)` for the related tables (`addTablesMessage`).
 */
export interface TableMenuAction {
  id: 'openModelFile' | 'showTableOnOtherDiagrams' | 'addRelatedTables' | 'moveTable' | 'copyTablePath' | 'revealTableInLibrary' | 'removeModel';
  label: string;
  title: string;
}

/** The Add Related Tables item's label: how many tables it adds (at most `ADD_TABLES_LIMIT` in one go). */
export function addRelatedTablesLabel(count: number): string {
  return count > ADD_TABLES_LIMIT
    ? `Add Related Tables (${ADD_TABLES_LIMIT} of ${count})`
    : `Add Related Tables (${count})`;
}

/**
 * A table's context-menu items, in order. A read-only canvas (the physical
 * stage) keeps only the ones that write nothing; Add Related Tables is there
 * when the table has related tables off this diagram (`related`, a count of
 * tables, not relationships; #365); Move Table… is for a DBML table (one
 * with a layer of its own). Remove from Diagram asks twice.
 */
export function tableMenuActions(options: { readOnly: boolean; dbml: boolean; related?: number }): TableMenuAction[] {
  const related = options.related ?? 0;
  const actions: TableMenuAction[] = [
    { id: 'openModelFile', label: 'Open Table File', title: "Open the table's file" },
    { id: 'showTableOnOtherDiagrams', label: 'Show on Other Diagrams…', title: 'Open another diagram that shows this table' },
  ];
  if (!options.readOnly && related > 0) {
    actions.push({
      id: 'addRelatedTables',
      label: addRelatedTablesLabel(related),
      title: related === 1
        ? 'Add the table this one has a relationship with to this diagram'
        : 'Add every table this one has a relationship with (either way) to this diagram',
    });
  }
  if (!options.readOnly && options.dbml) {
    actions.push({ id: 'moveTable', label: 'Move Table…', title: 'Move the table to another layer or schema folder' });
  }
  actions.push(
    { id: 'copyTablePath', label: 'Copy Path', title: "Copy the path of the table's file" },
    { id: 'revealTableInLibrary', label: 'Reveal in Table Library', title: 'Select the table in the sidebar' },
  );
  if (!options.readOnly) {
    actions.push({ id: 'removeModel', label: 'Remove from Diagram', title: 'Remove this table from this diagram. Its file stays in the Table Library.' });
  }
  return actions;
}

/** The header of the menu for several selected tables (#389). */
export function selectionMenuTitle(count: number): string {
  return `${count} tables selected`;
}

/** Its one item, and what the item says while it waits for the second click. */
export function removeSelectionLabel(count: number, confirming: boolean): string {
  return confirming ? `Click again to remove ${count} tables` : `Remove ${count} Tables from Diagram`;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ContextMenu() {
  const vscode = useVsCodeApi();
  const menuRef = useRef<HTMLDivElement>(null);
  const cardinalityButtonRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLUListElement>(null);

  const contextMenu = useEditorStore((s) => s.contextMenu);
  const closeContextMenu = useEditorStore((s) => s.closeContextMenu);
  const openFkDialogForEdit = useEditorStore((s) => s.openFkDialogForEdit);
  const domain = useEditorStore((s) => s.domain);
  const canvasContext = useEditorStore((s) => s.canvasContext);
  const nodes = useEditorStore((s) => s.nodes);
  const selectNode = useEditorStore((s) => s.selectNode);
  const isReadOnly = domain?.readOnly ?? false;
  // Right-clicking one of several selected tables acts on all of them (#389).
  // Read as the menu draws, never kept from the right-click: if the diagram
  // reloads before the second click, the label and the removal still agree.
  const selection = useMemo(
    () => (contextMenu?.type === 'node' && domain && !isReadOnly
      ? contextMenuSelection(removableSelectedTables(nodes, domain.models.map((m) => m.name)), contextMenu.modelName)
      : []),
    [contextMenu, domain, isReadOnly, nodes],
  );
  // A table's related tables off the diagram (the host's context, logical stage only): Add Related Tables (n).
  const related = contextMenu?.type === 'node' ? relatedTablesToAdd(canvasContext, domain, contextMenu.modelName) : [];

  // Track whether cardinality dropdown is open
  const [cardinalityOpen, setCardinalityOpen] = useState(false);
  // Track whether dropdown should flip upward
  const [dropdownFlipped, setDropdownFlipped] = useState(false);

  // Track delete confirmation state (two-click pattern)
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  // Adjusted position to keep menu within viewport
  const [adjustedPosition, setAdjustedPosition] = useState<{ x: number; y: number } | null>(null);

  // Reset state when context menu closes
  useEffect(() => {
    if (!contextMenu) {
      setCardinalityOpen(false);
      setConfirmingDelete(false);
      setAdjustedPosition(null);
    }
  }, [contextMenu]);

  // A new menu asks afresh before removing.
  useLayoutEffect(() => {
    if (contextMenu) setConfirmingDelete(false);
  }, [contextMenu]);

  // Adjust position after render to keep menu within viewport bounds (again
  // when Add Related Tables comes or goes: the context can arrive while it is open).
  useLayoutEffect(() => {
    if (!contextMenu || !menuRef.current) return;

    const menu = menuRef.current;
    const menuRect = menu.getBoundingClientRect();
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    let newX = contextMenu.x;
    let newY = contextMenu.y;

    if (contextMenu.x + menuRect.width > viewportWidth - VIEWPORT_PADDING) {
      newX = contextMenu.x - menuRect.width;
    }

    if (contextMenu.y + menuRect.height > viewportHeight - VIEWPORT_PADDING) {
      newY = contextMenu.y - menuRect.height;
    }

    newX = Math.max(VIEWPORT_PADDING, Math.min(newX, viewportWidth - menuRect.width - VIEWPORT_PADDING));
    newY = Math.max(VIEWPORT_PADDING, Math.min(newY, viewportHeight - menuRect.height - VIEWPORT_PADDING));

    setAdjustedPosition({ x: newX, y: newY });
  }, [contextMenu, related.length, selection.length]);

  // Adjust cardinality dropdown position when it opens
  useLayoutEffect(() => {
    if (!cardinalityOpen || !cardinalityButtonRef.current || !dropdownRef.current) {
      setDropdownFlipped(false);
      return;
    }

    const buttonRect = cardinalityButtonRef.current.getBoundingClientRect();
    const dropdownRect = dropdownRef.current.getBoundingClientRect();
    const viewportHeight = window.innerHeight;

    const spaceBelow = viewportHeight - buttonRect.bottom;
    const spaceAbove = buttonRect.top;
    const dropdownHeight = dropdownRect.height;

    if (spaceBelow < dropdownHeight + VIEWPORT_PADDING && spaceAbove > dropdownHeight + VIEWPORT_PADDING) {
      setDropdownFlipped(true);
    } else {
      setDropdownFlipped(false);
    }
  }, [cardinalityOpen]);

  // Close on click outside
  useEffect(() => {
    if (!contextMenu) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        closeContextMenu();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [contextMenu, closeContextMenu]);

  // Close on Escape key
  useEffect(() => {
    if (!contextMenu) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (cardinalityOpen) {
          setCardinalityOpen(false);
        } else {
          closeContextMenu();
        }
      }
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [contextMenu, closeContextMenu, cardinalityOpen]);

  // Handle delete relationship with confirmation
  const handleDeleteClick = useCallback(() => {
    if (!contextMenu || contextMenu.type !== 'edge') return;

    if (!confirmingDelete) {
      setConfirmingDelete(true);
    } else {
      const { fromModel, fromColumn, toModel, toColumn } = contextMenu.data;
      vscode.postMessage({
        type: 'removeRelationship',
        payload: { fromModel, fromColumn, toModel, toColumn },
      });
      closeContextMenu();
    }
  }, [contextMenu, vscode, closeContextMenu, confirmingDelete]);

  // Handle cardinality change
  const handleCardinalityChange = useCallback(
    (newCardinality: Cardinality) => {
      if (!contextMenu || contextMenu.type !== 'edge') return;

      const { fromModel, fromColumn, toModel, toColumn } = contextMenu.data;
      vscode.postMessage({
        type: 'updateRelationship',
        payload: { fromModel, fromColumn, toModel, toColumn, cardinality: newCardinality },
      });
      setCardinalityOpen(false);
      closeContextMenu();
    },
    [contextMenu, vscode, closeContextMenu],
  );

  // Handle swap cardinality (flip direction)
  const handleSwapCardinality = useCallback(() => {
    if (!contextMenu || contextMenu.type !== 'edge') return;

    const { fromModel, fromColumn, toModel, toColumn, cardinality } = contextMenu.data;
    vscode.postMessage({
      type: 'updateRelationship',
      payload: { fromModel, fromColumn, toModel, toColumn, cardinality: swapCardinality(cardinality) },
    });
    closeContextMenu();
  }, [contextMenu, vscode, closeContextMenu]);

  // Handle edit relationship (open the FK dialog in edit mode)
  const handleEditClick = useCallback(() => {
    if (!contextMenu || contextMenu.type !== 'edge') return;

    const { fromModel, fromColumn, toModel, toColumn, cardinality, role, pairs } = contextMenu.data;
    const editData: FkDialogEditData = {
      fromModel,
      fromColumn,
      toModel,
      toColumn,
      cardinality,
      ...(role ? { role } : {}),
      // A composite foreign key opens with all its pairs (#133 L2).
      ...(pairs && pairs.length > 1 ? { pairs: pairs.map((p) => ({ ...p })) } : {}),
    };
    openFkDialogForEdit(editData);
    closeContextMenu();
  }, [contextMenu, openFkDialogForEdit, closeContextMenu]);

  // --- Early return if not visible ---
  if (!contextMenu) return null;

  // --- Several selected tables: the selection's menu ---
  if (contextMenu.type === 'node' && selection.length > 0) {
    const displayX = adjustedPosition?.x ?? contextMenu.x;
    const displayY = adjustedPosition?.y ?? contextMenu.y;
    const title = selectionMenuTitle(selection.length);

    const removeSelection = () => {
      if (!confirmingDelete) {
        setConfirmingDelete(true);
        return;
      }
      // The same message as the Delete key: one edit, one undo step, and the
      // host's single "Delete their table files too?" question.
      vscode.postMessage({ type: 'removeModels', payload: { modelNames: selection } });
      selectNode(null);
      closeContextMenu();
    };

    return (
      <div
        ref={menuRef}
        className="context-menu"
        style={{
          left: displayX,
          top: displayY,
          visibility: adjustedPosition ? 'visible' : 'hidden',
        }}
        role="menu"
        aria-label={`${title} actions`}
      >
        <div className="context-menu__header">
          <span className="context-menu__title">{title}</span>
        </div>
        <div className="context-menu__divider" />
        <button
          className="context-menu__item context-menu__item--danger"
          onClick={removeSelection}
          role="menuitem"
          title="Remove the selected tables from this diagram. Their files stay in the Table Library. (Delete)"
        >
          {removeSelectionLabel(selection.length, confirmingDelete)}
        </button>
      </div>
    );
  }

  // --- Node context menu ---
  if (contextMenu.type === 'node') {
    const { modelName } = contextMenu;

    const displayX = adjustedPosition?.x ?? contextMenu.x;
    const displayY = adjustedPosition?.y ?? contextMenu.y;
    const actions = tableMenuActions({
      readOnly: isReadOnly,
      // Move Table moves DBML table files: only a table with a layer of its own has one.
      dbml: domain?.models.find((m) => m.name === modelName)?.layer !== undefined,
      related: related.length,
    });

    const runAction = (action: TableMenuAction) => {
      if (action.id === 'removeModel' && !confirmingDelete) {
        setConfirmingDelete(true);
        return;
      }
      if (action.id === 'addRelatedTables') {
        // The same message as the detail panel's "Add all related": one edit, one undo step.
        const message = addTablesMessage(related);
        if (message) vscode.postMessage(message);
      } else {
        vscode.postMessage({ type: action.id, payload: { modelName } } as WebviewMessage);
      }
      closeContextMenu();
    };

    return (
      <div
        ref={menuRef}
        className="context-menu"
        style={{
          left: displayX,
          top: displayY,
          visibility: adjustedPosition ? 'visible' : 'hidden',
        }}
        role="menu"
        aria-label={`${modelName} actions`}
      >
        <div className="context-menu__header">
          <span className="context-menu__title">{modelName}</span>
        </div>
        {actions.length > 0 && <div className="context-menu__divider" />}
        {actions.map((action) => (
          <div key={action.id}>
            {action.id === 'removeModel' && <div className="context-menu__divider" />}
            <button
              className={`context-menu__item${action.id === 'removeModel' ? ' context-menu__item--danger' : ''}`}
              onClick={() => runAction(action)}
              role="menuitem"
              title={action.title}
            >
              {action.id === 'removeModel' && confirmingDelete ? 'Click again to remove' : action.label}
            </button>
          </div>
        ))}
      </div>
    );
  }

  // --- Annotation context menu ---
  if (contextMenu.type === 'annotation') {
    const { annotationId } = contextMenu;
    const displayX = adjustedPosition?.x ?? contextMenu.x;
    const displayY = adjustedPosition?.y ?? contextMenu.y;

    // Find annotation's linked model from domain viewConfig
    const annotation = domain?.viewConfig.annotations?.find((a) => a.id === annotationId);
    const isLinked = !!annotation?.linkedModel;

    const handleDeleteAnnotation = () => {
      vscode.postMessage({ type: 'removeAnnotation', payload: { id: annotationId } });
      closeContextMenu();
    };

    const handleColorChange = (color: AnnotationColor) => {
      vscode.postMessage({ type: 'updateAnnotation', payload: { id: annotationId, color } });
      closeContextMenu();
    };

    const handleLinkModel = (modelName: string) => {
      vscode.postMessage({ type: 'updateAnnotation', payload: { id: annotationId, linkedModel: modelName } });
      closeContextMenu();
    };

    const handleUnlink = () => {
      vscode.postMessage({ type: 'updateAnnotation', payload: { id: annotationId, linkedModel: null } });
      closeContextMenu();
    };

    return (
      <div
        ref={menuRef}
        className="context-menu"
        style={{
          left: displayX,
          top: displayY,
          visibility: adjustedPosition ? 'visible' : 'hidden',
        }}
        role="menu"
      >
        <div className="context-menu__header">
          <span className="context-menu__title">Note</span>
          {!isReadOnly && (
            <div className="context-menu__header-actions">
              <button
                className="context-menu__delete-link"
                onClick={handleDeleteAnnotation}
                role="menuitem"
              >
                Remove
              </button>
            </div>
          )}
        </div>

        {!isReadOnly && (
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
        )}
      </div>
    );
  }

  // --- Edge context menu ---
  const edge = contextMenu.data as FkEdgeData;

  // Ghost edges exist only in the comparison stage — block mutations
  const isGhostEdge = edge.discrepancyStatus === 'missing';
  const isEditable = !isReadOnly && !isGhostEdge;

  // Get current cardinality label
  const currentOption = CARDINALITY_OPTIONS.find((opt) => opt.value === edge.cardinality);
  const cardinalityLabel = currentOption?.label ?? edge.cardinality;

  const displayX = adjustedPosition?.x ?? contextMenu.x;
  const displayY = adjustedPosition?.y ?? contextMenu.y;

  return (
    <div
      ref={menuRef}
      className="context-menu"
      style={{
        left: displayX,
        top: displayY,
        visibility: adjustedPosition ? 'visible' : 'hidden',
      }}
      role="menu"
    >
      {/* Relationship details header */}
      <div className="context-menu__header">
        <span className="context-menu__title">Relationship</span>
        {isEditable && (
          <div className="context-menu__header-actions">
            <button
              className="context-menu__edit-link"
              onClick={handleEditClick}
              role="menuitem"
            >
              Edit...
            </button>
            <button
              className={`context-menu__delete-link${confirmingDelete ? ' context-menu__delete-link--confirming' : ''}`}
              onClick={handleDeleteClick}
              role="menuitem"
            >
              {confirmingDelete ? 'Confirm?' : 'Remove'}
            </button>
          </div>
        )}
      </div>

      {/* Relationship info */}
      <div className="context-menu__info">
        <div className="context-menu__row">
          <span className="context-menu__label">From</span>
          <span className="context-menu__value">
            {edge.fromModel}.<strong>{edge.pairs && edge.pairs.length > 1 ? `(${edge.pairs.map((p) => p.fromColumn).join(', ')})` : edge.fromColumn}</strong>
          </span>
        </div>
        <div className="context-menu__row">
          <span className="context-menu__label">To</span>
          <span className="context-menu__value">
            {edge.toModel}.<strong>{edge.pairs && edge.pairs.length > 1 ? `(${edge.pairs.map((p) => p.toColumn).join(', ')})` : edge.toColumn}</strong>
          </span>
        </div>

        {/* Cardinality with dropdown (editable) or label (read-only) */}
        <div className="context-menu__row context-menu__row--cardinality">
          <span className="context-menu__label">How many</span>
          {!isEditable ? (
            <span className="context-menu__value">{cardinalityLabel}</span>
          ) : (
            <div className="context-menu__cardinality-control">
              <div className="context-menu__cardinality-wrapper">
                <button
                  ref={cardinalityButtonRef}
                  className="context-menu__cardinality-button"
                  onClick={() => setCardinalityOpen(!cardinalityOpen)}
                  aria-haspopup="listbox"
                  aria-expanded={cardinalityOpen}
                >
                  {cardinalityLabel}
                  <span className={`context-menu__cardinality-arrow${dropdownFlipped ? ' context-menu__cardinality-arrow--flipped' : ''}`}>▾</span>
                </button>
                {cardinalityOpen && (
                  <ul
                    ref={dropdownRef}
                    className={`context-menu__cardinality-dropdown${dropdownFlipped ? ' context-menu__cardinality-dropdown--flipped' : ''}`}
                    role="listbox"
                  >
                    {CARDINALITY_OPTIONS.map((option) => (
                      <li
                        key={option.value}
                        className={`context-menu__cardinality-option${
                          option.value === edge.cardinality ? ' context-menu__cardinality-option--selected' : ''
                        }`}
                        role="option"
                        aria-selected={option.value === edge.cardinality}
                        onClick={() => handleCardinalityChange(option.value)}
                      >
                        {option.label}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <button
                className="context-menu__swap-btn"
                onClick={handleSwapCardinality}
                title={`Swap to ${swapCardinality(edge.cardinality).replace(/-/g, ' ')}`}
                aria-label="Swap cardinality direction"
              >
                &#x21c4;
              </button>
            </div>
          )}
        </div>
      </div>
      {isGhostEdge && (
        <div className="context-menu__ghost-hint">
          Only in comparison stage — use Sync to add
        </div>
      )}
    </div>
  );
}
