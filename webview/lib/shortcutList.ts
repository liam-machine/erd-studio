/**
 * The canvas's shortcuts as the "?" panel lists them. The keys themselves are
 * handled in `useCanvasShortcuts` (undo and redo by VS Code); a shortcut
 * added there belongs here too.
 */

import type { LegendShortcut } from '@erd-studio/renderer/editor';

/** `mac`: ⌘ and ⌥ instead of Ctrl and Alt. `dbt`: there is a Physical stage to switch to. */
export function canvasShortcuts({ mac, dbt }: { mac: boolean; dbt: boolean }): LegendShortcut[] {
  const mod = mac ? '⌘' : 'Ctrl+';
  const alt = mac ? '⌥' : 'Alt+';
  return [
    { label: 'Search tables', keys: `${mod}F` },
    { label: 'Undo / Redo', keys: mac ? '⌘Z / ⇧⌘Z' : 'Ctrl+Z / Ctrl+Shift+Z' },
    { label: 'Auto layout', keys: 'Shift+L' },
    { label: 'Move the canvas / select tables', keys: 'V / S' },
    { label: 'Remove what is selected', keys: 'Delete' },
    { label: 'Rename the selected column', keys: 'F2' },
    ...(dbt ? [{ label: 'Logical / Physical', keys: `${alt}1 / ${alt}2` }] : []),
    { label: 'Add a note', keys: 'Double-click the canvas' },
    { label: 'Draw a relationship', keys: 'Hold a column, then drag' },
    { label: 'Open this panel', keys: 'Shift+?' },
  ];
}
