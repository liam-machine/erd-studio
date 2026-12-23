/**
 * Segmented — one choice out of a few, side by side (a radio group): the
 * View menu's columns, relationship lines and dragging. The arrow keys move
 * the choice, as in any radio group; Tab goes past it.
 */

import type { KeyboardEvent, ReactNode } from 'react';

export interface SegmentedOption<V extends string> {
  value: V;
  label: string;
  title?: string;
  icon?: ReactNode;
  /** The shortcut that makes the same choice. */
  shortcut?: string;
}

interface SegmentedProps<V extends string> {
  label: string;
  options: ReadonlyArray<SegmentedOption<V>>;
  /** The choice in force, or null before it is known. */
  value: V | null;
  onChange: (value: V) => void;
}

export function Segmented<V extends string>({ label, options, value, onChange }: SegmentedProps<V>) {
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (step === 0) return;
    // The canvas has arrow-key shortcuts of its own.
    e.preventDefault();
    e.stopPropagation();
    const at = options.findIndex((o) => o.value === value);
    const next = (at + step + options.length) % options.length;
    onChange(options[next].value);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next].focus();
  };

  return (
    <div className="toolbar__lp-track" role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map((o, i) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={o.label}
            aria-keyshortcuts={o.shortcut}
            tabIndex={on || (value === null && i === 0) ? 0 : -1}
            className={`toolbar__lp-pill view-menu__option${on ? ' toolbar__lp-pill--on' : ''}`}
            title={o.title}
            onClick={() => onChange(o.value)}
          >
            {o.icon}
            {o.label}
            {o.shortcut && <kbd className="view-menu__key">{o.shortcut}</kbd>}
          </button>
        );
      })}
    </div>
  );
}
