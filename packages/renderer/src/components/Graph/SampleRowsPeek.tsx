/**
 * SampleRowsPeek — the canvas card's sample-rows icon and its hover card
 * (#384): a quick look at a table's sample rows (its DBML file's `records`
 * block) without selecting the table.
 *
 * The icon shows on a logical table whose node carries `sampleRowCount`
 * (`transformSubjectArea`); the node never carries the rows. The card reads
 * them from the store only while it is open, and draws them with the Detail
 * panel's own `SampleDataTable`, cut to {@link PEEK_ROWS_SHOWN} rows and
 * {@link PEEK_LINES_SHOWN} column lines, with a line saying what was left out.
 *
 * Like HoverTip it is portalled to document.body and takes no pointer, so it
 * can never steal a node drag; unlike HoverTip:
 * - its anchor's `aria-label` is a fixed "Sample data: N rows", never a
 *   value (rows may be real data, and an attribute sits in the DOM all the
 *   time);
 * - it opens on hover after the usual delay, never while a button is held
 *   (a relationship drag passing over the icon), or at once on keyboard
 *   focus only (`:focus-visible`), so a focus the mouse or a window switch
 *   gives back never opens it;
 * - any pointer press, wheel (zoom or pan) or Escape closes it (an Escape it
 *   uses goes no further, so the Detail panel and selection stay), because the
 *   card is placed once and a drag or zoom would otherwise leave it behind
 *   over other tables while the pointer never leaves the icon;
 * - it unmounts with the icon, so rows that disappear on a refresh take an
 *   open card with them and it never comes back on its own.
 *
 * It posts nothing, logs nothing and offers no copy button.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEditorStore } from '../../store/editorStore';
import { SampleDataTable, sampleDataLines } from '../DetailPanel/SampleDataSection';
import { IconRows } from '../DetailPanel/panelIcons';
import './SampleRowsPeek.css';

/** Delay before the card appears on hover, matching HoverTip and ColumnTooltip. */
const HOVER_DELAY_MS = 450;

/** Gap (px) between the icon and the card. */
const CARD_GAP = 6;

/** Margin (px) the card keeps from the viewport's edges. */
const VIEWPORT_MARGIN = 8;

/** How many rows the card shows (the Detail panel shows 10). */
export const PEEK_ROWS_SHOWN = 5;

/** How many column lines the card shows. */
export const PEEK_LINES_SHOWN = 12;

/** Whether a focus on `el` came from the keyboard. Without `:focus-visible` support, yes. */
function focusIsVisible(el: Element): boolean {
  try { return el.matches(':focus-visible'); } catch { return true; }
}

/** The icon's accessible name: the row count, never a value. */
export function sampleRowsLabel(rowCount: number): string {
  return `Sample data: ${rowCount === 1 ? '1 row' : `${rowCount} rows`}`;
}

/** The note under a cut card, or null when it shows everything. */
export function peekCutNote(shownRows: number, totalRows: number, shownLines: number, totalLines: number): string | null {
  const parts: string[] = [];
  if (totalRows > shownRows) parts.push(`${shownRows} of ${totalRows} rows`);
  if (totalLines > shownLines) parts.push(`${shownLines} of ${totalLines} columns`);
  if (parts.length === 0) return null;
  return `Showing ${parts.join(' and ')}. Select the table to see more in the Detail panel.`;
}

interface SampleRowsCardProps {
  id: string;
  modelName: string;
  tableName: string;
  anchorRef: React.RefObject<HTMLElement | null>;
}

/** The open card: the rows, read from the store now, placed beside the icon. */
function SampleRowsCard({ id, modelName, tableName, anchorRef }: SampleRowsCardProps) {
  // The model object itself (a stable reference between store updates that do not touch it).
  const model = useEditorStore((s) =>
    s.domain?.stage === 'logical' ? s.domain.models.find((m) => m.name === modelName) : undefined,
  );

  const positionRef = useCallback(
    (card: HTMLDivElement | null) => {
      if (!card || !anchorRef.current) { return; }
      const anchor = anchorRef.current.getBoundingClientRect();
      const self = card.getBoundingClientRect();

      let left = anchor.left + anchor.width / 2 - self.width / 2;
      left = Math.max(VIEWPORT_MARGIN, Math.min(left, window.innerWidth - self.width - VIEWPORT_MARGIN));

      // Below the header by default (the card is tall); above when it fits there and not below.
      const roomBelow = window.innerHeight - anchor.bottom - CARD_GAP - VIEWPORT_MARGIN;
      const roomAbove = anchor.top - CARD_GAP - VIEWPORT_MARGIN;
      const above = self.height > roomBelow && roomAbove > roomBelow;
      let top = above ? anchor.top - CARD_GAP - self.height : anchor.bottom + CARD_GAP;
      top = Math.max(VIEWPORT_MARGIN, top);

      card.style.top = `${top}px`;
      card.style.left = `${left}px`;
      if (above) { card.classList.add('sample-rows-peek--above'); }
      card.classList.add('sample-rows-peek--visible');
    },
    [anchorRef],
  );

  const data = model?.sampleData;
  if (!model || !data || data.rows.length === 0) { return null; }

  const allLines = sampleDataLines(model.columns, data, PEEK_ROWS_SHOWN);
  if (allLines.length === 0) { return null; }
  const lines = allLines.slice(0, PEEK_LINES_SHOWN);
  const shown = Math.min(data.rows.length, PEEK_ROWS_SHOWN);
  const total = Math.max(data.rows.length, data.totalRows);
  const note = peekCutNote(shown, total, lines.length, allLines.length);

  return createPortal(
    <div ref={positionRef} id={id} className="sample-rows-peek" role="tooltip">
      <div className="sample-rows-peek__title">
        Sample data <span className="sample-rows-peek__count">({total === 1 ? '1 row' : `${total} rows`})</span>
      </div>
      <div className="sample-rows-peek__grid">
        <SampleDataTable tableName={tableName} lines={lines} shown={shown} />
      </div>
      {note && <p className="sample-rows-peek__more">{note}</p>}
    </div>,
    document.body,
  );
}

export interface SampleRowsPeekProps {
  /** The node id: what the store's model is found by. */
  modelName: string;
  /** The name the header prints, for the card's screen-reader caption. */
  tableName: string;
  /** How many rows the table file holds (`TableNodeData.sampleRowCount`). */
  rowCount: number;
}

/** The header icon; the card while it is open. */
export function SampleRowsPeek({ modelName, tableName, rowCount }: SampleRowsPeekProps) {
  const id = useId();
  const ref = useRef<HTMLButtonElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A press on the icon focuses it: that focus is the mouse's, not the keyboard's.
  const pressed = useRef(false);
  const [open, setOpen] = useState(false);

  const clearTimer = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
  }, []);
  const close = useCallback(() => { clearTimer(); setOpen(false); }, [clearTimer]);
  const openLater = useCallback(() => {
    clearTimer();
    timer.current = setTimeout(() => { timer.current = null; setOpen(true); }, HOVER_DELAY_MS);
  }, [clearTimer]);

  // While the card is open, a press anywhere (a node or canvas drag starts
  // with one), a wheel (zoom, pan) or Escape closes it. Only while open, so a
  // canvas of many tables carries no listener per table. (A card about to
  // open is cancelled by leaving the icon, which any drag off it does.)
  useEffect(() => {
    if (!open) { return undefined; }
    // The Escape that closes the card is used up: the canvas's own Escape
    // (close the Detail panel, then clear the selection) waits for the next one.
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') { return; }
      e.stopPropagation();
      close();
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('wheel', close, { capture: true, passive: true });
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('wheel', close, { capture: true } as EventListenerOptions);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open, close]);

  useEffect(() => clearTimer, [clearTimer]);

  return (
    <>
      <button
        type="button"
        ref={ref}
        className="model-node__sample-rows nodrag"
        aria-label={sampleRowsLabel(rowCount)}
        aria-describedby={open ? id : undefined}
        onMouseEnter={(e) => { if (e.buttons === 0) { openLater(); } }}
        onMouseLeave={close}
        onPointerDown={() => { pressed.current = true; }}
        onFocus={(e) => {
          if (pressed.current) { pressed.current = false; return; }
          if (!focusIsVisible(e.currentTarget)) { return; }
          clearTimer();
          setOpen(true);
        }}
        onBlur={() => { pressed.current = false; close(); }}
      >
        <IconRows size={12} />
      </button>
      {open && <SampleRowsCard id={id} modelName={modelName} tableName={tableName} anchorRef={ref} />}
    </>
  );
}
