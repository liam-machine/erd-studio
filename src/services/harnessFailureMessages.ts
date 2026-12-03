/**
 * The words for an AI helper install or update that failed (#388): Update
 * All, the DBML project's Update AI Helper Files, Install AI Helper Files…
 * and Set Up My AI Helper all say it the same way. A folder the user may not
 * write and a full disk are said in plain words, with the folder named
 * (project-relative) and Show Folder to open it; any other failure is ERD
 * Studio's, so the user is told so and offered Send Feedback, with the raw
 * error in the report (redacted) and never in the toast. Each assistant is
 * named as the picker names it, never by its internal id, and a target left
 * part-updated is said to be (Try Again finishes it).
 *
 * vscode-free, so every message and its buttons are unit-tested without a
 * host. Shown with `showErrorWithActions`, never `showCommandFailure`: the
 * install already records its own usage telemetry (`recordHarnessInstalls`).
 */

import * as path from 'path';

import {
  SEND_FEEDBACK_BUTTON,
  TRY_AGAIN_BUTTON,
  classifyWriteFailure,
  feedbackPrefill,
  oursMessage,
  projectRelative,
  type FeedbackPrefill,
} from './commandErrors';
import { SHOW_FOLDER_BUTTON } from './diagramCommandErrors';
import type { HarnessInstallResult } from './harnessService';

/** Whether the files were being updated (an older ERD Studio wrote them) or installed. */
export type HarnessVerb = 'update' | 'install';

/** One assistant's install, as the message needs it. */
export interface HarnessAttempt {
  /** The assistant as the picker names it (`HarnessTarget.label`; codicons are dropped). */
  label: string;
  ok: boolean;
  /** Failed after writing some of its files. */
  partial?: boolean;
  /** The file or folder the write was refused at (absolute). */
  failedPath?: string;
  errno?: string;
  /** The raw error, for Send Feedback's report only. */
  error?: string;
  /** The target's main file: the folder named when the error named no path. */
  filePath?: string;
}

/** A failure in words, its buttons in order, and what they act on. */
export interface HarnessFailureNotice {
  message: string;
  buttons: string[];
  /** The folder Show Folder reveals (absolute). */
  folder?: string;
  /** Send Feedback's prefill, when a failure is ERD Studio's. */
  feedback?: FeedbackPrefill;
}

/** The titles Send Feedback's report and the "ours" sentence start with. */
export const UPDATE_HELPERS_TITLE = 'Updating the AI helper files';
export const INSTALL_HELPERS_TITLE = 'Installing the AI helper files';
export const SET_UP_HELPER_TITLE = 'Set Up My AI Helper';

/**
 * An assistant's name as the picker shows it, without its icon or the list
 * after a dash: `$(folder-library) Agent Skills — GitHub Copilot, …` is
 * `Agent Skills` (that list would name Copilot twice beside its own file).
 */
export function harnessLabel(label: string): string {
  return label.replace(/\$\([^)]+\)\s*/g, '').split(' — ')[0].trim();
}

/** `HarnessService.install()`'s result, as the message needs it. */
export function harnessAttempt(result: HarnessInstallResult): HarnessAttempt {
  return {
    label: result.target.label,
    ok: result.success,
    ...(result.partial ? { partial: true } : {}),
    ...(result.failedPath ? { failedPath: result.failedPath } : {}),
    ...(result.errno ? { errno: result.errno } : {}),
    ...(result.error ? { error: result.error } : {}),
    filePath: result.filePath,
  };
}

/** "A", "A and B", "A, B and C". */
function list(items: readonly string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}` : items[0] ?? '';
}

/** A project-relative folder with a trailing `/`; the project itself is `the project folder`. */
function shownFolder(workspaceRoot: string, folder: string): string {
  if (path.relative(workspaceRoot, folder) === '') return 'the project folder';
  return `${projectRelative(workspaceRoot, folder)}/`;
}

/**
 * The attempt's error as the classifier reads it (its errno, else the errno
 * in its text), plus a file another program holds open (EBUSY, on Windows):
 * the user's to close, as Delete Diagram says it (`deleteFailure`).
 */
function failureOf(a: HarnessAttempt): ReturnType<typeof classifyWriteFailure> | 'locked' {
  const kind = classifyWriteFailure(Object.assign(new Error(a.error ?? ''), a.errno ? { code: a.errno } : {}));
  if (kind === 'other' && (a.errno === 'EBUSY' || /\bEBUSY\b/.test(a.error ?? ''))) return 'locked';
  return kind;
}

/**
 * The message and buttons for a run of AI helper installs, or undefined when
 * none failed. One sentence per failed assistant whose folder is refused
 * (each names its folder), one for a full disk, one for ERD Studio's own
 * failures, then one naming the assistants that did work. Buttons: Show
 * Folder (a refused folder), Send Feedback (a failure of ours), Try Again.
 */
export function harnessFailureNotice(
  attempts: readonly HarnessAttempt[],
  ctx: { workspaceRoot: string; verb: HarnessVerb; title: string },
): HarnessFailureNotice | undefined {
  const failed = attempts.filter((a) => !a.ok);
  if (failed.length === 0) return undefined;
  const past = ctx.verb === 'update' ? 'updated' : 'installed';
  const files = (labels: readonly string[]) => `the ${list(labels.map(harnessLabel))} helper files`;
  const outcome = (a: HarnessAttempt) =>
    a.partial ? `only some of ${files([a.label])} were ${past}` : `${files([a.label])} were not ${past}`;
  const finish = (partial: boolean) => (partial ? `click Try Again to ${ctx.verb} the rest` : 'try again');

  const sentences: string[] = [];
  let folder: string | undefined;

  for (const a of failed.filter((f) => failureOf(f) === 'permission' || failureOf(f) === 'locked')) {
    // The folder the write was refused in: the parent of what the error names
    // (`install()` moves a recursive mkdir's path up to the part that could
    // not be made). A read-only file in a writable folder fails too, hence
    // "and the files in it".
    const at = path.dirname(a.failedPath ?? a.filePath ?? path.join(ctx.workspaceRoot, '_'));
    folder ??= at;
    const shown = shownFolder(ctx.workspaceRoot, at);
    sentences.push(failureOf(a) === 'locked'
      ? `Another program has a file in ${shown} open, so ${outcome(a)}. Close it, then ${finish(a.partial === true)}.`
      : `ERD Studio isn't allowed to write to ${shown}, so ${outcome(a)}. ` +
        `Make sure you can write to that folder and the files in it, then ${finish(a.partial === true)}.`);
  }

  const full = failed.filter((f) => failureOf(f) === 'disk-full');
  if (full.length > 0) {
    const partial = full.some((a) => a.partial);
    sentences.push(`The disk is full, so ${list(full.map(outcome))}. Free up some space, then ${finish(partial)}.`);
  }

  const ours = failed.filter((f) => failureOf(f) === 'other');
  let feedback: FeedbackPrefill | undefined;
  if (ours.length > 0) {
    const doing = `while writing ${files(ours.map((a) => a.label))}`;
    const one = ours.length === 1;
    const left = ours.some((a) => a.partial)
      ? `only some of ${one ? 'them' : 'their files'} were ${past}`
      : one ? `they were not ${past}` : `none of them were ${past}`;
    sentences.push(oursMessage(ctx.title, doing, left));
    const raw = ours.map((a) => `${one ? '' : `${harnessLabel(a.label)}: `}${a.error ?? '(no message)'}`).join('\n');
    feedback = feedbackPrefill(ctx.title, doing, new Error(raw));
  }

  const done = attempts.filter((a) => a.ok).map((a) => a.label);
  if (done.length > 0) sentences.push(`The ${list(done.map(harnessLabel))} helper files were ${past}.`);

  return {
    message: sentences.join(' '),
    buttons: [
      ...(folder !== undefined ? [SHOW_FOLDER_BUTTON] : []),
      ...(ours.length > 0 ? [SEND_FEEDBACK_BUTTON] : []),
      TRY_AGAIN_BUTTON,
    ],
    ...(folder !== undefined ? { folder } : {}),
    ...(feedback ? { feedback } : {}),
  };
}
