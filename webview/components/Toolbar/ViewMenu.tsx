/**
 * ViewMenu — the toolbar's **View** button and its menu: everything that
 * changes how the diagram is drawn or how the pointer works, and nothing that
 * changes the diagram. Which columns the tables show, the line under each
 * table's name, how relationship lines are drawn, and what a drag on the
 * canvas does (left out on a read-only diagram, which has nothing to select
 * for). On every stage. The menu stays open while choices are tried.
 */

import { useState } from 'react';
import { DEFAULT_TABLE_SUBTITLE, normaliseTableSubtitle } from '@erd-studio/core';
import { tableSubtitleLabel } from '@erd-studio/renderer/editor';

import { useEditorStore } from '../../store/editorStore';
import { ColumnChoice, describeColumns } from './ColumnChoice';
import { LineStyleSwitch } from './LineStyleSwitch';
import { Segmented } from './Segmented';
import { TableSubtitleSelect } from './TableSubtitleSelect';
import { IconChevronDown, IconView } from './toolbarIcons';
import { useToolbarMenu } from './useToolbarMenu';
import './ViewMenu.css';

export function ViewMenu() {
  const [open, setOpen] = useState(false);
  const rootRef = useToolbarMenu(open, () => setOpen(false));
  const readOnly = useEditorStore((s) => s.domain?.readOnly === true);
  const canvasMode = useEditorStore((s) => s.canvasMode);
  const setCanvasMode = useEditorStore((s) => s.setCanvasMode);
  const columns = useEditorStore((s) => describeColumns(s.tableDetail ?? null, s.columnFilter ?? null));
  const underName = useEditorStore((s) => tableSubtitleLabel(normaliseTableSubtitle(s.tableSubtitle ?? DEFAULT_TABLE_SUBTITLE), s.domain?.fields));

  return (
    <div className="toolbar__dropdown" ref={rootRef}>
      <button
        type="button"
        className={`toolbar__dropdown-trigger${open ? ' toolbar__dropdown-trigger--open' : ''}`}
        onClick={() => setOpen((o) => !o)}
        title={`How the diagram is drawn. ${columns ? `Columns: ${columns}. ` : ''}Under each name: ${underName}.`}
        aria-label="View"
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        <IconView />
        <span className="toolbar__label">View</span>
        <span className="toolbar__dropdown-arrow"><IconChevronDown size={11} /></span>
      </button>
      {open && (
        <div className="toolbar__dropdown-menu view-menu" role="dialog" aria-label="View">
          <ColumnChoice />
          <TableSubtitleSelect />
          <div className="view-menu__group">
            <span className="view-menu__label">Relationship lines</span>
            <LineStyleSwitch />
          </div>
          {!readOnly && (
            <div className="view-menu__group">
              <span className="view-menu__label">Dragging the canvas</span>
              <Segmented
                label="Dragging the canvas"
                value={canvasMode === 'select' ? 'select' : 'pan'}
                onChange={setCanvasMode}
                options={[
                  { value: 'pan', label: 'Moves it', shortcut: 'V' },
                  { value: 'select', label: 'Selects tables', shortcut: 'S' },
                ]}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
