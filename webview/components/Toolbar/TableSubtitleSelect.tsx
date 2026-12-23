/**
 * TableSubtitleSelect — the View menu's "Under each name" list: what the line
 * under every table's name shows.
 *
 *   - the project's table fields (Grain, Purpose, … and the team's own)
 *   - "Not in your list": values the tables on this diagram carry that the
 *     field list does not name (an `owner` with no `fields.yml`)
 *   - Description, and Nothing (no line)
 *
 * A view preference, not an edit: shown on every stage and on read-only
 * diagrams. A pick switches the canvas at once (the store's `tableSubtitle`)
 * and posts `setTableSubtitle`, which writes the
 * `erdStudio.canvas.tableSubtitle` setting; the host then tells every open
 * canvas the value (`tableSubtitle`), so every diagram follows. A table with
 * no value for the choice shows no line.
 */

import { useCallback, useMemo } from 'react';
import { DEFAULT_TABLE_SUBTITLE, normaliseTableSubtitle } from '@erd-studio/core';
import { tableSubtitleOptions, type TableSubtitleOption } from '@erd-studio/renderer/editor';

import { useEditorStore } from '../../store/editorStore';
import { useSend } from '../../hooks/useMessageBus';

/** The headings the list's groups are shown under (the fields of the list need none). */
export const TABLE_SUBTITLE_GROUP_HEADINGS: Partial<Record<TableSubtitleOption['group'], string>> = {
  carried: 'Not in your list',
  missing: 'Not in this project',
};

const GROUP_ORDER: ReadonlyArray<TableSubtitleOption['group']> = ['list', 'carried', 'missing', 'other'];

/** Mounted only while the View menu is open: building the list reads every table on the diagram. */
export function TableSubtitleSelect() {
  const domain = useEditorStore((s) => s.domain);
  const chosen = useEditorStore((s) => normaliseTableSubtitle(s.tableSubtitle ?? DEFAULT_TABLE_SUBTITLE));
  const setTableSubtitle = useEditorStore((s) => s.setTableSubtitle);
  const send = useSend();
  const options = useMemo(() => tableSubtitleOptions(domain, chosen), [domain, chosen]);

  const choose = useCallback(
    (value: string) => {
      setTableSubtitle?.(value);
      send({ type: 'setTableSubtitle', payload: { tableSubtitle: value } });
    },
    [setTableSubtitle, send],
  );

  return (
    <label className="view-menu__row" title="Shown on every diagram. A table with nothing written for it shows no line.">
      <span className="view-menu__label">Under each name</span>
      <select className="view-menu__select" value={chosen} onChange={(e) => choose(e.target.value)}>
        {GROUP_ORDER.map((group) => {
          const rows = options.filter((o) => o.group === group)
            .map((o) => <option key={o.value} value={o.value}>{o.label}</option>);
          const heading = TABLE_SUBTITLE_GROUP_HEADINGS[group];
          return heading && rows.length > 0 ? <optgroup key={group} label={heading}>{rows}</optgroup> : rows;
        })}
      </select>
    </label>
  );
}
