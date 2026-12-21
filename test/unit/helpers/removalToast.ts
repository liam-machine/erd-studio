/**
 * The canvas's removal toast, as a host test sees it: what the provider posted
 * after a removal, and the presses it answers.
 */

interface Panel {
  _postedMessages: unknown[];
  _simulateMessage: (message: unknown) => Promise<void>;
}

interface Toast {
  id: number;
  message: string;
  files: number;
}

/** The toast on `panel`'s canvas now; null when none was posted or the last one was withdrawn. */
export function removalToast(panel: Panel): Toast | null {
  const posted = (panel._postedMessages as Array<{ type: string; payload: Toast | null }>).filter((m) => m.type === 'itemsRemoved');
  return posted.at(-1)?.payload ?? null;
}

/** Press Delete File Too… on the toast. */
export function pressDeleteFiles(panel: Panel): Promise<void> {
  const toast = removalToast(panel);
  if (!toast?.files) throw new Error(`No Delete File Too… on the canvas: ${JSON.stringify(toast)}`);
  return panel._simulateMessage({ type: 'deleteRemovedFiles', payload: { id: toast.id } });
}

/** Press Undo on the toast. */
export function pressUndo(panel: Panel): Promise<void> {
  const toast = removalToast(panel);
  if (!toast) throw new Error('No removal toast on the canvas');
  return panel._simulateMessage({ type: 'undoRemoval', payload: { id: toast.id } });
}
