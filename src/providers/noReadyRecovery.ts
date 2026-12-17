/**
 * What a canvas or the draft preview offers when its page never comes up
 * (ERD Studio 2.0 B13): `ReadyWatch` saw no `ready` 30 s after the panel was
 * shown, so the page threw before React mounted, or never loaded. The crash
 * screen lives in the page, so it cannot show; the host asks instead, in the
 * same plain words: a problem in ERD Studio, not in the user's files, with
 * Reload and Send Feedback. The caller acts on the choice and counts it with
 * the crash screen's keys (`crashFallbackReload` / `crashFallbackFeedback`).
 *
 * When the page Reload made stays blank too (#442), the host asks once more,
 * with Reload Window: a new page from the same window did not help, a new
 * window usually does. There is no third notice.
 */

import * as vscode from 'vscode';

import { RELOAD_WINDOW_BUTTON, SEND_FEEDBACK_BUTTON } from '../services/commandErrors';
import type { CrashFallbackAction } from '../types/webviewError';

export const NO_READY_RELOAD_BUTTON = 'Reload';

/** The command Reload Window runs. */
export const RELOAD_WINDOW_COMMAND = 'workbench.action.reloadWindow';

/** The notification's words for each page. */
export function noReadyMessage(surface: 'canvas' | 'draft'): string {
  const what = surface === 'draft' ? 'The draft preview didn\'t open.' : 'This diagram didn\'t open.';
  return `${what} This is a problem in ERD Studio, not in your files.`;
}

/** The second notification's words (#442): the page Reload made did not open either. */
export function noReadyAgainMessage(surface: 'canvas' | 'draft'): string {
  const what = surface === 'draft' ? 'The draft preview still didn\'t open.' : 'This diagram still didn\'t open.';
  return `${what} This is a problem in ERD Studio, not in your files. Reloading the window usually fixes it.`;
}

/**
 * What a canvas says when its page is the static "ERD Studio was updated"
 * page (#442): an update removed the running version's files, so the page
 * cannot run and only a new window opens the diagram.
 */
export const UPDATED_PAGE_MESSAGE = 'ERD Studio was updated. Reload the window to open this diagram.';

/** Ask once; resolves the button pressed, or undefined when dismissed. Never rejects. */
export async function askNoReadyRecovery(surface: 'canvas' | 'draft'): Promise<CrashFallbackAction | undefined> {
  try {
    const choice = await vscode.window.showWarningMessage(noReadyMessage(surface), NO_READY_RELOAD_BUTTON, SEND_FEEDBACK_BUTTON);
    if (choice === NO_READY_RELOAD_BUTTON) return 'reload';
    if (choice === SEND_FEEDBACK_BUTTON) return 'feedback';
  } catch {
    // A notification that fails to show changes nothing.
  }
  return undefined;
}

/**
 * The second notice (#442). Resolves `reloadWindow` or `feedback`, or
 * undefined when dismissed. The caller runs Reload Window
 * ({@link reloadWindow}) and Send Feedback. Never rejects.
 */
export async function askNoReadyAgain(surface: 'canvas' | 'draft'): Promise<'reloadWindow' | 'feedback' | undefined> {
  try {
    const choice = await vscode.window.showWarningMessage(noReadyAgainMessage(surface), RELOAD_WINDOW_BUTTON, SEND_FEEDBACK_BUTTON);
    if (choice === RELOAD_WINDOW_BUTTON) return 'reloadWindow';
    if (choice === SEND_FEEDBACK_BUTTON) return 'feedback';
  } catch {
    // A notification that fails to show changes nothing.
  }
  return undefined;
}

/** Offer Reload Window for the "ERD Studio was updated" page (#442), and run it when pressed. Never rejects. */
export async function offerUpdatedPageReload(): Promise<void> {
  try {
    const choice = await vscode.window.showInformationMessage(UPDATED_PAGE_MESSAGE, RELOAD_WINDOW_BUTTON);
    if (choice === RELOAD_WINDOW_BUTTON) await reloadWindow();
  } catch {
    // A notification that fails to show changes nothing.
  }
}

/** Reload the VS Code window. Never rejects. */
export async function reloadWindow(): Promise<void> {
  try {
    await vscode.commands.executeCommand(RELOAD_WINDOW_COMMAND);
  } catch {
    // Nothing more to offer.
  }
}
