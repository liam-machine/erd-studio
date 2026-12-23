/**
 * useToolbarMenu — what every menu and popover of the toolbar does while it
 * is open: a press outside closes it, Escape closes it and gives the focus
 * back to its button, and it is moved sideways when it would run off the
 * edge of a narrow editor.
 *
 * Put the returned ref on the element that holds both the button (the one
 * with `aria-expanded`) and the menu.
 */

import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

/** Clearance a menu keeps from the editor's left and right edges. */
const MENU_EDGE_GAP = 8;

/** How far to move a menu so it lies inside the editor; the left edge wins when it cannot. */
export function menuShift(left: number, right: number, viewport: number): number {
  const over = Math.min(0, viewport - MENU_EDGE_GAP - right);
  return Math.max(over, MENU_EDGE_GAP - left);
}

export function useToolbarMenu<T extends HTMLElement = HTMLDivElement>(open: boolean, close: () => void): RefObject<T> {
  const rootRef = useRef<T>(null);
  const closeRef = useRef(close);
  closeRef.current = close;

  useLayoutEffect(() => {
    if (!open) return;
    const menu = rootRef.current?.querySelector<HTMLElement>('.toolbar__dropdown-menu, .toolbar__lp');
    if (!menu) return;
    // The opening animation scales the menu, so the width is the layout's own.
    const parent = menu.offsetParent?.getBoundingClientRect();
    if (!parent || menu.offsetWidth === 0) return;
    const left = parent.left + menu.offsetLeft;
    const shift = menuShift(left, left + menu.offsetWidth, window.innerWidth);
    if (shift < 0 || left < MENU_EDGE_GAP) menu.style.marginLeft = `${Math.round(shift)}px`;
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) closeRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // Not on to the canvas shortcuts, which would clear the selection behind the menu.
      e.stopPropagation();
      const root = rootRef.current;
      if (root?.contains(document.activeElement)) root.querySelector<HTMLElement>('[aria-expanded="true"]')?.focus();
      closeRef.current();
    };
    // The capture phase: React Flow stops a press on the canvas from bubbling.
    window.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [open]);

  return rootRef;
}
