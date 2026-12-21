/**
 * AddExistingTableDialog — dialog for adding existing models to a domain.
 *
 * Displays a searchable, filterable list of models from three sources:
 * - Library: models with YAML definitions in .erd-studio/logical-models/
 * - dbt: models defined in dbt .yml schema files
 * - Compiled: models only in compiled manifest (no .yml file)
 *
 * Each model shows its source badge, file path, and metadata.
 * Filter chips let the user show/hide each source type.
 *
 * Several models can be picked at once: a click ticks or unticks a row, and
 * "Select all" ticks every row the search and filters show. One pick posts
 * `addExistingModel { modelName }` as before; more post one `addExistingModels`, which
 * the host adds in one edit (one undo step). Double-click adds that row, with
 * any others ticked. A v4 domain (no central model store) picks one at a time.
 *
 * On a large Table Library opened before its files were read, some rows
 * arrive with `detailsPending` (name and file only). Opening the dialog then
 * asks the host for the rest (`requestExistingTables`); the rows fill in when
 * its `existingTables` answer arrives.
 *
 * The New Table dialog opens this one with its search filled in
 * (`addExistingModelDialogSearch`) when the name typed there is already a
 * Table Library table. With nothing to add and no dbt project, the empty
 * state offers "New Table" instead.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Panel } from '@xyflow/react';

import { useEditorStore } from '../../store/editorStore';
import { useSend } from '../../hooks/useMessageBus';
import type { ExistingTablePreview, ManifestModelPreview } from '../../../src/types/display';
import { ADD_EXISTING_TABLES_LIMIT } from '../../../src/types/messages';
import { ADD_EXISTING_TABLES_LABEL } from '../../../src/types/canvasLabels';
import './AddExistingModelDialog.css';

// ---------------------------------------------------------------------------
// Source configuration
// ---------------------------------------------------------------------------

type SourceKey = 'logical' | 'yml' | 'manifest';

const SOURCE_CONFIG: Record<SourceKey, { label: string; description: string }> = {
  logical: { label: 'Logical', description: 'ERD Studio Table Library' },
  yml: { label: 'Physical', description: 'dbt .yml schema file' },
  manifest: { label: 'Compiled', description: 'Compiled manifest only' },
};

/**
 * What the dialog picks a row by: its name, unique among the rows, except a
 * Table Library row the host lists with its schema folder (two tables of one
 * name in different schema folders), which is picked by its name and file.
 */
function rowKey(model: ExistingTablePreview | ManifestModelPreview): string {
  return 'schemaFolder' in model && model.schemaFolder !== undefined ? `${model.name}\u0000${model.sourcePath}` : model.name;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function AddExistingTableDialog() {
  const isOpen = useEditorStore((s) => s.addExistingModelDialogOpen);
  const setAddExistingModelDialogOpen = useEditorStore((s) => s.setAddExistingModelDialogOpen);
  const initialSearch = useEditorStore((s) => s.addExistingModelDialogSearch);
  const setNewModelDialogOpen = useEditorStore((s) => s.setNewModelDialogOpen);
  const existingModels = useEditorStore((s) => s.existingModels);
  const manifestModels = useEditorStore((s) => s.manifestModels);
  const modelFolder = useEditorStore((s) => s.domain?.modelFolder);
  // No dbt project: the only source is the Table Library, so no dbt advice.
  const logicalOnly = useEditorStore((s) => s.logicalOnly);
  // The host adds several at once only into a v5 domain (`addExistingModels`).
  const canPickMany = useEditorStore((s) => (s.domain?.schemaVersion ?? 5) >= 5);
  const send = useSend();

  // Use existingModels if available (v5), fall back to manifestModels (v4 compat)
  const models: (ExistingTablePreview | ManifestModelPreview)[] =
    existingModels.length > 0 ? existingModels : manifestModels;

  // Local state
  const [searchQuery, setSearchQuery] = useState('');
  // Picked rows (rowKey), in the order they were ticked.
  const [selected, setSelected] = useState<string[]>([]);
  const [activeFilters, setActiveFilters] = useState<Set<SourceKey>>(
    new Set(['logical', 'yml', 'manifest']),
  );

  // Compute source counts for filter chips
  const sourceCounts = useMemo(() => {
    const counts: Record<SourceKey, number> = { logical: 0, yml: 0, manifest: 0 };
    for (const m of models) {
      const source = 'source' in m ? (m.source as SourceKey) : 'manifest';
      counts[source]++;
    }
    return counts;
  }, [models]);

  // Filter models by search query + active source filters
  const filteredModels = useMemo(() => {
    let result = models;

    // Source filter
    result = result.filter((m) => {
      const source = 'source' in m ? (m.source as SourceKey) : 'manifest';
      return activeFilters.has(source);
    });

    // Text search
    if (searchQuery.trim()) {
      const query = searchQuery.toLowerCase();
      result = result.filter(
        (m) =>
          m.name.toLowerCase().includes(query) ||
          m.schema.toLowerCase().includes(query) ||
          m.description.toLowerCase().includes(query) ||
          ('sourcePath' in m && (m as ExistingTablePreview).sourcePath.toLowerCase().includes(query)),
      );
    }

    return result;
  }, [models, searchQuery, activeFilters]);

  // Rows the host has not read yet: ask for them once each time the dialog opens.
  const detailsPending = useMemo(
    () => existingModels.some((m) => m.detailsPending === true),
    [existingModels],
  );
  // Asked when the dialog opens with rows pending, and again when a refresh
  // while it is open brings rows back pending (an outside change to many
  // table files); never twice while a request is outstanding.
  const asked = useRef(false);
  useEffect(() => {
    if (!isOpen || !detailsPending) {
      asked.current = false;
      return;
    }
    if (asked.current) return;
    asked.current = true;
    send({ type: 'requestExistingTables' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, detailsPending]);

  // Escape closes the dialog through the store, not handleClose: start the
  // next opening clean either way, so no tick survives into it unseen. An
  // opening with a search (from the New Table dialog) starts filtered by it.
  useEffect(() => {
    if (isOpen) {
      if (initialSearch) setSearchQuery(initialSearch);
      return;
    }
    setSearchQuery('');
    setSelected([]);
    setActiveFilters(new Set(['logical', 'yml', 'manifest']));
  }, [isOpen, initialSearch]);

  // Handlers
  const handleClose = useCallback(() => {
    setAddExistingModelDialogOpen(false);
    setSearchQuery('');
    setSelected([]);
    setActiveFilters(new Set(['logical', 'yml', 'manifest']));
  }, [setAddExistingModelDialogOpen]);

  // Nothing to add: swap to the New Table dialog.
  const handleNewTable = useCallback(() => {
    handleClose();
    setNewModelDialogOpen(true);
  }, [handleClose, setNewModelDialogOpen]);

  // Only the rows on screen count: a pick hidden by the search or a filter is
  // dropped, so Add never adds a model the user cannot see ticked.
  const shownNames = useMemo(() => new Set(filteredModels.map(rowKey)), [filteredModels]);
  const visibleSelected = useMemo(
    () => selected.filter((name) => shownNames.has(name)),
    [selected, shownNames],
  );

  const handleToggle = useCallback((modelName: string) => {
    setSelected((prev) => {
      if (!canPickMany) return [modelName];
      const shown = prev.filter((name) => shownNames.has(name));
      if (shown.includes(modelName)) return shown.filter((name) => name !== modelName);
      return shown.length >= ADD_EXISTING_TABLES_LIMIT ? shown : [...shown, modelName];
    });
  }, [canPickMany, shownNames]);

  const allShownSelected = filteredModels.length > 0 && visibleSelected.length === filteredModels.length;
  const atLimit = visibleSelected.length >= ADD_EXISTING_TABLES_LIMIT;
  const overLimit = filteredModels.length > ADD_EXISTING_TABLES_LIMIT;

  // Ticks every shown row, up to the limit; picks hidden by the search go.
  const handleSelectAllShown = useCallback(() => {
    setSelected((prev) => {
      const next = prev.filter((key) => filteredModels.some((m) => rowKey(m) === key));
      for (const m of filteredModels) {
        if (next.length >= ADD_EXISTING_TABLES_LIMIT) break;
        if (!next.includes(rowKey(m))) next.push(rowKey(m));
      }
      return next;
    });
  }, [filteredModels]);

  const handleClearSelection = useCallback(() => {
    setSelected([]);
  }, []);

  const addModels = useCallback((keys: readonly string[]) => {
    const rows = keys.map((key) => models.find((m) => rowKey(m) === key)).filter((m): m is ExistingTablePreview | ManifestModelPreview => m !== undefined);
    if (rows.length === 0) return;
    // A row the host lists with its schema folder is named by its file too: another schema
    // folder may hold a table of its name. Every other row goes by its name, as before.
    const fileOf = (m: ExistingTablePreview | ManifestModelPreview): string => ('schemaFolder' in m && m.schemaFolder !== undefined ? m.sourcePath : '');
    const byFile = rows.some((m) => fileOf(m) !== '');
    if (rows.length === 1) {
      send({ type: 'addExistingModel', payload: { modelName: rows[0].name, ...(byFile ? { sourcePath: fileOf(rows[0]) } : {}) } });
    } else {
      send({ type: 'addExistingModels', payload: { modelNames: rows.map((m) => m.name), ...(byFile ? { sourcePaths: rows.map(fileOf) } : {}) } });
    }
    handleClose();
  }, [send, handleClose, models]);

  const handleAdd = useCallback(() => addModels(visibleSelected), [addModels, visibleSelected]);

  // Adds the double-clicked row together with any other ticked rows — with
  // nothing else ticked, that row alone, as before. (Its two clicks have
  // already ticked and unticked it.)
  const handleDoubleClick = useCallback(
    (modelName: string) => {
      const others = canPickMany ? visibleSelected.filter((name) => name !== modelName) : [];
      addModels([...others.slice(0, ADD_EXISTING_TABLES_LIMIT - 1), modelName]);
    },
    [addModels, canPickMany, visibleSelected],
  );

  const toggleFilter = useCallback((source: SourceKey) => {
    setActiveFilters((prev) => {
      const next = new Set(prev);
      if (next.has(source)) {
        // Don't allow deselecting all filters
        if (next.size > 1) {
          next.delete(source);
        }
      } else {
        next.add(source);
      }
      return next;
    });
  }, []);

  if (!isOpen) {
    return null;
  }

  // Empty state
  if (models.length === 0) {
    return (
      <Panel position="top-center" className="add-existing-model-dialog">
        <div className="add-existing-model-dialog__header">
          <h3 className="add-existing-model-dialog__title">{ADD_EXISTING_TABLES_LABEL}</h3>
          <button
            className="add-existing-model-dialog__close"
            onClick={handleClose}
            title="Close dialog"
            aria-label="Close dialog"
          >
            ×
          </button>
        </div>
        <div className="add-existing-model-dialog__content">
          <div className="add-existing-model-dialog__empty">
            <p>No tables available to add.</p>
            <p className="add-existing-model-dialog__empty-hint">
              {logicalOnly ? (
                <>
                  Tables you create in any diagram are saved to the Table Library and can be added here.
                </>
              ) : modelFolder ? (
                <>
                  No dbt models found in <code>{modelFolder}/</code>. Add <code>.yml</code> schema files to your dbt project or run <code>dbt compile</code>.
                </>
              ) : (
                <>
                  Add <code>.yml</code> schema files to your dbt project, add tables to the Table Library, or run <code>dbt compile</code>.
                </>
              )}
            </p>
            {logicalOnly && (
              <button
                type="button"
                className="add-existing-model-dialog__button add-existing-model-dialog__button--primary"
                onClick={handleNewTable}
              >
                New Table
              </button>
            )}
          </div>
        </div>
      </Panel>
    );
  }

  return (
    <Panel
      position="top-center"
      className="add-existing-model-dialog"
      // Escape closes it from the search field too (the canvas shortcut
      // handler ignores keys typed into an input).
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); handleClose(); } }}
    >
      {/* Header */}
      <div className="add-existing-model-dialog__header">
        <h3 className="add-existing-model-dialog__title">{ADD_EXISTING_TABLES_LABEL}</h3>
        <button
          className="add-existing-model-dialog__close"
          onClick={handleClose}
          title="Close dialog"
          aria-label="Close dialog"
        >
          ×
        </button>
      </div>

      {/* Content */}
      <div className="add-existing-model-dialog__content">
        {/* Search */}
        <div className="add-existing-model-dialog__search">
          <svg
            className="add-existing-model-dialog__search-icon"
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            aria-hidden="true"
          >
            <circle cx="7" cy="7" r="4.5" />
            <path d="M10.4 10.4 14 14" strokeLinecap="round" />
          </svg>
          <input
            type="text"
            className="add-existing-model-dialog__search-input"
            placeholder="Search tables..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            autoFocus
          />
          <span className="add-existing-model-dialog__search-count">
            {filteredModels.length} of {models.length}
          </span>
        </div>

        {detailsPending && (
          <div className="add-existing-model-dialog__pending" role="status">
            Reading table details…
          </div>
        )}

        {/* Selection */}
        {canPickMany && <div className="add-existing-model-dialog__selection">
          <span className="add-existing-model-dialog__selection-count">
            {visibleSelected.length} selected
          </span>
          <button
            className="add-existing-model-dialog__link"
            onClick={handleSelectAllShown}
            disabled={allShownSelected || atLimit}
            title={overLimit
              ? `At most ${ADD_EXISTING_TABLES_LIMIT} tables can be added at once`
              : logicalOnly ? 'Tick every table the search shows' : 'Tick every table the search and filters show'}
          >
            {overLimit ? `Select first ${ADD_EXISTING_TABLES_LIMIT} shown` : `Select all ${filteredModels.length} shown`}
          </button>
          <button
            className="add-existing-model-dialog__link"
            onClick={handleClearSelection}
            disabled={selected.length === 0}
          >
            Clear
          </button>
        </div>}

        {/* Source filter chips. Without dbt every table is from the Table Library: nothing to filter by. */}
        {!logicalOnly && <div className="add-existing-model-dialog__filters">
          {(Object.keys(SOURCE_CONFIG) as SourceKey[]).map((source) => {
            const count = sourceCounts[source];
            if (count === 0) return null;
            const isActive = activeFilters.has(source);
            return (
              <button
                key={source}
                className={`add-existing-model-dialog__filter-chip add-existing-model-dialog__filter-chip--${source}${isActive ? ' add-existing-model-dialog__filter-chip--active' : ''}`}
                onClick={() => toggleFilter(source)}
                title={`${isActive ? 'Hide' : 'Show'} ${SOURCE_CONFIG[source].description}`}
              >
                {SOURCE_CONFIG[source].label}
                <span className="add-existing-model-dialog__filter-count">{count}</span>
              </button>
            );
          })}
        </div>}

        {/* Model List */}
        <div className="add-existing-model-dialog__list" role="listbox" aria-multiselectable={canPickMany} aria-label="Tables">
          {filteredModels.length === 0 ? (
            <div className="add-existing-model-dialog__no-results">
              {logicalOnly ? 'No tables match your search' : 'No tables match your search or filters'}
            </div>
          ) : (
            filteredModels.map((model) => {
              const source: SourceKey = 'source' in model ? (model.source as SourceKey) : 'manifest';
              const sourcePath = 'sourcePath' in model ? (model as ExistingTablePreview).sourcePath : undefined;
              return (
                <TableItem
                  key={rowKey(model)}
                  model={model}
                  rowKey={rowKey(model)}
                  source={source}
                  sourcePath={sourcePath}
                  isSelected={visibleSelected.includes(rowKey(model))}
                  showCheck={canPickMany}
                  showSource={!logicalOnly}
                  onToggle={handleToggle}
                  onDoubleClick={handleDoubleClick}
                />
              );
            })
          )}
        </div>
      </div>

      {/* Footer */}
      <div className="add-existing-model-dialog__footer">
        <button
          className="add-existing-model-dialog__button add-existing-model-dialog__button--secondary"
          onClick={handleClose}
        >
          Cancel
        </button>
        <button
          className="add-existing-model-dialog__button add-existing-model-dialog__button--primary"
          onClick={handleAdd}
          disabled={visibleSelected.length === 0}
        >
          {visibleSelected.length > 1 ? `Add ${visibleSelected.length} Tables` : 'Add Table'}
        </button>
      </div>
    </Panel>
  );
}

// ---------------------------------------------------------------------------
// ModelItem subcomponent
// ---------------------------------------------------------------------------

interface TableItemProps {
  model: ManifestModelPreview;
  /** What the dialog picks the row by: its name, or for a row listed with its schema folder, its name and file. */
  rowKey: string;
  source: SourceKey;
  sourcePath?: string;
  isSelected: boolean;
  showCheck: boolean;
  /** Where the row comes from (its badge): only told apart in a dbt project. */
  showSource: boolean;
  onToggle: (name: string) => void;
  onDoubleClick: (name: string) => void;
}

function TableItem({ model, rowKey: key, source, sourcePath, isSelected, showCheck, showSource, onToggle, onDoubleClick }: TableItemProps) {
  const handleClick = useCallback(() => {
    onToggle(key);
  }, [onToggle, key]);

  const handleDblClick = useCallback(() => {
    onDoubleClick(key);
  }, [onDoubleClick, key]);

  return (
    <div
      className={`add-existing-model-dialog__item ${isSelected ? 'add-existing-model-dialog__item--selected' : ''}`}
      onClick={handleClick}
      onDoubleClick={handleDblClick}
      role="option"
      aria-selected={isSelected}
    >
      <div className="add-existing-model-dialog__item-main">
        {showCheck && <input
          type="checkbox"
          className="add-existing-model-dialog__item-check"
          checked={isSelected}
          readOnly
          tabIndex={-1}
          aria-hidden="true"
        />}
        <span className="add-existing-model-dialog__item-name">{model.name}</span>
        {showSource && <span className={`add-existing-model-dialog__item-source add-existing-model-dialog__item-source--${source}`}>
          {SOURCE_CONFIG[source].label}
        </span>}
        {model.schema && (
          <span className="add-existing-model-dialog__item-schema">{model.schema}</span>
        )}
      </div>
      {sourcePath && (
        <div className="add-existing-model-dialog__item-path" title={sourcePath}>
          {sourcePath}
        </div>
      )}
      <div className="add-existing-model-dialog__item-meta">
        <span className="add-existing-model-dialog__item-columns">
          {'detailsPending' in model && model.detailsPending
            ? 'Reading…'
            : `${model.columnCount} column${model.columnCount !== 1 ? 's' : ''}`}
        </span>
        {model.description && (
          <span className="add-existing-model-dialog__item-desc" title={model.description}>
            {model.description.length > 60 ? model.description.slice(0, 60) + '...' : model.description}
          </span>
        )}
      </div>
    </div>
  );
}
