/**
 * ColumnEditor — editable column list for the DetailPanel.
 *
 * Renders columns in file order (user-controlled via drag-to-reorder) as one
 * grouped, inset list. Supports adding new columns and inline editing; with
 * several columns selected, the bulk actions float at the foot of the panel.
 * Uses ColumnRowEditor for consistent column row rendering.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';

import { ColumnRowEditor } from '../common/ColumnRowEditor';
import { BulkColumnActions } from './BulkColumnActions';
import { IconCollapseAll, IconExpandAll, IconPlus, IconTable } from './panelIcons';
import { FieldsSection, type FieldsTable } from './FieldsSection';
import { useIsViewer, useSend } from '../../host/canvasEnvironment';
import { useColumnReorder } from '../../hooks/useColumnReorder';
import { useEditorStore } from '../../store/editorStore';
import { STARTING_FIELD_LIST, resolveColumnFields } from '@erd-studio/core';
import type { DisplayColumn, DisplayTable, FieldList } from '@erd-studio/core';
import type { ColumnDef, TableRole } from '@erd-studio/core';
import type { ColumnKeyType, UpdateColumnPayloadColumn } from '@erd-studio/core';
import type { ColumnFieldVisibility } from '../common/ColumnRowEditor';
import './ColumnEditor.css';

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface ColumnEditorProps {
  modelName: string;
  columns: DisplayColumn[];
  /** Whether this model/stage is read-only. */
  readOnly?: boolean;
  /** Parent model's role — passed to column rows for conditional SCD/additive dropdowns. */
  modelRole?: TableRole;
  /** The project's field list (`DisplaySubjectArea.fields`); the starting set when absent. */
  fields?: FieldList;
  /** No dbt project: the column Fields show no "from dbt" badge. */
  logicalOnly?: boolean;
}

/**
 * Which of a column's typed fields its row shows: those the field list
 * names (and that suit the table's role), and any with a value.
 */
export function columnFieldVisibility(column: DisplayColumn, table: FieldsTable, list: FieldList): ColumnFieldVisibility {
  const ids = new Set(resolveColumnFields(column, table as DisplayTable, list).map((row) => row.id));
  return { scdType: ids.has('scdType'), additiveType: ids.has('additiveType'), naturalKey: ids.has('naturalKey') };
}

/**
 * A read-only row (the viewer, the physical stage) shows only the typed
 * fields that have a value: an empty, disabled "Not set" dropdown says nothing.
 */
export function valueOnlyFieldVisibility(column: DisplayColumn): ColumnFieldVisibility {
  return { scdType: column.scdType != null, additiveType: !!column.additiveType, naturalKey: true };
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function ColumnEditor({ modelName, columns, readOnly, modelRole, fields, logicalOnly }: ColumnEditorProps) {
  const send = useSend();
  const viewer = useIsViewer();
  const fieldList = fields ?? STARTING_FIELD_LIST;
  // The columns' fields read only the table's role.
  const fieldsTable = useMemo<FieldsTable>(() => (modelRole ? { modelRole } : {}), [modelRole]);

  // Column selection state from store
  const selectedColumns = useEditorStore((s) => s.selectedColumns);
  const editingColumn = useEditorStore((s) => s.editingColumn);
  const selectColumn = useEditorStore((s) => s.selectColumn);
  const toggleColumnSelection = useEditorStore((s) => s.toggleColumnSelection);
  const selectColumnRange = useEditorStore((s) => s.selectColumnRange);
  const clearColumnSelection = useEditorStore((s) => s.clearColumnSelection);

  // State for whether we're adding a new column
  const [isAddingColumn, setIsAddingColumn] = useState(false);

  // State for tracking expanded columns (by column name)
  const [expandedColumns, setExpandedColumns] = useState<Set<string>>(new Set());

  // All column names (for duplicate validation)
  const existingColumnNames = useMemo(
    () => columns.map((c) => c.name),
    [columns],
  );

  const isEditable = !readOnly;

  // Column reorder via drag handle
  const handleReorder = useCallback(
    (orderedNames: string[]) => {
      send({
        type: 'reorderColumns',
        payload: { modelName, orderedNames },
      });
    },
    [send, modelName],
  );

  const { orderedColumns, dragIndex, dropIndex, getDragHandleProps } = useColumnReorder({
    columns,
    onReorder: handleReorder,
  });

  // Handle adding a new column
  const handleAddColumn = useCallback(() => {
    if (isAddingColumn) return;
    setIsAddingColumn(true);
  }, [isAddingColumn]);

  // Handle saving a column (add or update)
  const handleColumnUpdate = useCallback(
    (oldName: string, updated: UpdateColumnPayloadColumn, isNew: boolean) => {
      if (isNew) {
        // addColumn has nothing to fall back to — drop explicit-clear sentinels.
        const { scdType, additiveType, ...rest } = updated;
        const column: ColumnDef = {
          ...rest,
          ...(scdType != null ? { scdType } : {}),
          ...(additiveType ? { additiveType } : {}),
        };
        send({
          type: 'addColumn',
          payload: { modelName, column },
        });
        setIsAddingColumn(false);
      } else {
        send({
          type: 'updateColumn',
          payload: { modelName, oldColumnName: oldName, column: updated },
        });
      }
    },
    [send, modelName],
  );

  // Handle deleting a column
  const handleColumnDelete = useCallback(
    (columnName: string) => {
      send({
        type: 'removeColumn',
        payload: { modelName, columnName },
      });
    },
    [send, modelName],
  );

  // Handle cancelling new column add
  const handleCancelNew = useCallback(() => {
    setIsAddingColumn(false);
  }, []);

  // Expand all columns
  const handleExpandAll = useCallback(() => {
    setExpandedColumns(new Set(columns.map((c) => c.name)));
  }, [columns]);

  // Collapse all columns
  const handleCollapseAll = useCallback(() => {
    setExpandedColumns(new Set());
  }, []);

  // Handle toggling a single column's expanded state
  const handleToggleExpand = useCallback((columnName: string, opts?: { altKey?: boolean }) => {
    if (opts?.altKey) {
      // Alt+Click: expand all if this column was collapsed, collapse all if it was expanded
      setExpandedColumns((prev) => prev.has(columnName) ? new Set() : new Set(columns.map((c) => c.name)));
    } else {
      setExpandedColumns((prev) => {
        const next = new Set(prev);
        if (next.has(columnName)) {
          next.delete(columnName);
        } else {
          next.add(columnName);
        }
        return next;
      });
    }
  }, [columns]);

  // Prune stale selections when columns change (e.g. column deleted externally)
  useEffect(() => {
    const currentNames = new Set(columns.map((c) => c.name));
    const pruned = selectedColumns.filter((n) => currentNames.has(n));
    if (pruned.length !== selectedColumns.length) {
      // Some selected columns no longer exist — update store
      if (pruned.length === 0) {
        clearColumnSelection();
      } else {
        // Directly set to pruned list via selectColumn for single, or rebuild
        // We use a low-level approach: clear and re-select
        // Note: This is a rare edge case (column deleted while selected)
        clearColumnSelection();
      }
    }
  }, [columns, selectedColumns, clearColumnSelection]);

  // Build selection handler that checks modifier keys
  const handleColumnSelect = useCallback(
    (columnName: string, e: React.MouseEvent) => {
      const allNames = orderedColumns.map((c) => c.name);
      if (e.shiftKey) {
        selectColumnRange(columnName, allNames);
      } else if (e.ctrlKey || e.metaKey) {
        toggleColumnSelection(columnName);
      } else {
        selectColumn(columnName);
      }
    },
    [orderedColumns, selectColumn, toggleColumnSelection, selectColumnRange],
  );

  // Handle toggling key type (PK/FK/NK)
  const handleToggleKey = useCallback(
    (columnName: string, keyType: ColumnKeyType, currentValue: boolean) => {
      send({
        type: 'toggleColumnKey',
        payload: { modelName, columnName, keyType, value: !currentValue },
      });
    },
    [send, modelName],
  );

  // Check expansion state for UI
  const anyExpanded = expandedColumns.size > 0;

  // New column template for when user clicks "Add Column"
  const newColumnTemplate: DisplayColumn = {
    name: '',
    dataType: fields?.dataTypes?.[0]?.type ?? 'STRING',
    description: '',
    isPrimaryKey: false,
    isForeignKey: false,
    isNaturalKey: false,
  };

  return (
    <div className="column-editor">
      {/* Header */}
      <div className="column-editor__header">
        <h4 className="column-editor__title">
          Columns ({columns.length})
        </h4>
        <div className="column-editor__header-actions">
          {/* Expand / collapse all: one toggling icon */}
          {columns.length > 0 && (
            <div className="column-editor__expand-controls">
              {anyExpanded ? (
                <button
                  className="column-editor__expand-btn"
                  onClick={handleCollapseAll}
                  data-tooltip="Collapse all"
                  aria-label="Collapse all descriptions"
                >
                  <IconCollapseAll size={13} />
                </button>
              ) : (
                <button
                  className="column-editor__expand-btn"
                  onClick={handleExpandAll}
                  data-tooltip="Expand all"
                  aria-label="Expand all descriptions"
                >
                  <IconExpandAll size={13} />
                </button>
              )}
            </div>
          )}
          {isEditable && (
            <button
              className="column-editor__add-btn column-editor__add-btn--icon"
              onClick={handleAddColumn}
              disabled={isAddingColumn}
              data-tooltip="Add column"
              aria-label="Add column"
            >
              <IconPlus size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Column list */}
      <div className="column-editor__list">
        {columns.length === 0 && !isAddingColumn && (
          <div className="column-editor__empty">
            <span className="column-editor__empty-icon"><IconTable size={18} /></span>
            <span className="column-editor__empty-title">No columns{isEditable ? ' yet' : ''}</span>
            {isEditable && (
              <span className="column-editor__empty-hint">Add the first column to start shaping this table.</span>
            )}
          </div>
        )}

        {orderedColumns.map((col, idx) => (
          <ColumnRowEditor
            key={col.name}
            column={col}
            mode={isEditable ? 'editable' : 'readonly'}
            existingColumnNames={existingColumnNames}
            onUpdate={isEditable ? (updated) => handleColumnUpdate(col.name, updated, false) : undefined}
            onDelete={isEditable ? () => handleColumnDelete(col.name) : undefined}
            showIndicators={true}
            showDelete={isEditable}
            onTogglePK={viewer ? undefined : () => handleToggleKey(col.name, 'PK', col.isPrimaryKey)}
            onToggleFK={viewer ? undefined : () => handleToggleKey(col.name, 'FK', col.isForeignKey)}
            onToggleNK={viewer ? undefined : () => handleToggleKey(col.name, 'NK', col.isNaturalKey)}
            // Several PK columns are one composite key, never a fault: no "multiple primary keys" warning.
            showMultiplePKWarning={false}
            modelRole={modelRole}
            fieldVisibility={viewer ? valueOnlyFieldVisibility(col) : (isEditable ? columnFieldVisibility(col, fieldsTable, fieldList) : valueOnlyFieldVisibility(col))}
            expanded={expandedColumns.has(col.name)}
            onToggleExpand={(opts) => handleToggleExpand(col.name, opts)}
            dragHandleProps={isEditable ? getDragHandleProps(idx) : undefined}
            isDragOver={dropIndex === idx && dragIndex !== idx}
            isBeingDragged={dragIndex === idx}
            isSelected={selectedColumns.includes(col.name)}
            onSelect={(e) => handleColumnSelect(col.name, e)}
            isEditingActive={editingColumn === col.name}
            metaSlot={
              <FieldsSection
                modelName={modelName}
                table={fieldsTable}
                column={col}
                fields={fieldList}
                readOnly={!isEditable}
                logicalOnly={logicalOnly}
              />
            }
          />
        ))}

        {/* Pending new column (inline add) - at the bottom */}
        {isAddingColumn && (
          <ColumnRowEditor
            key="__new__"
            column={newColumnTemplate}
            mode="new"
            existingColumnNames={existingColumnNames}
            onUpdate={(updated) => handleColumnUpdate('', updated, true)}
            onCancel={handleCancelNew}
            showIndicators={true}
            showDelete={false}
            modelRole={modelRole}
            fieldVisibility={columnFieldVisibility(newColumnTemplate, fieldsTable, fieldList)}
            expanded={true}
            onToggleExpand={() => {}}
          />
        )}

        {/* The list's last row: add a column (any list the user can edit). */}
        {isEditable && (
          <button
            className="column-editor__add-btn column-editor__add-btn--bottom"
            onClick={handleAddColumn}
            disabled={isAddingColumn}
            title="Add column"
          >
            <IconPlus size={12} />
            {columns.length === 0 ? 'Add the first column' : 'Add column'}
          </button>
        )}
      </div>

      {/* Bulk actions — shown when several columns are selected; floats at the foot of the panel while the list scrolls. */}
      {isEditable && selectedColumns.length > 1 && (
        <BulkColumnActions
          modelName={modelName}
          selectedColumns={selectedColumns}
          columns={columns}
          onClearSelection={clearColumnSelection}
        />
      )}
    </div>
  );
}
