/**
 * The words for a table file that could not be deleted (#482), shared by the
 * canvas's **Delete File Too…** and the Table Library's **Delete Table** so
 * they cannot disagree: whose problem it is, the file at fault with a button
 * that opens it, and what was deleted, which the caller finds out from the
 * disk rather than from where the failure was thrown.
 *
 * vscode-free, so every message and its buttons are unit-tested without a host.
 */

import { DbmlEditRefused } from '@erd-studio/core/dbml';

import { AmbiguousTableName } from './ambiguousTableName';
import { OPEN_FILE_BUTTON, SEND_FEEDBACK_BUTTON, SHOW_FILE_BUTTON, TRY_AGAIN_BUTTON, classifyWriteFailure, isFileBusy, projectRelative } from './commandErrors';
import { UnreadableDbmlFileRefused } from './dbmlRefusals';
import { knownCauseOrOurs, oursFailure, type CommandFailure } from './diagramCommandErrors';
import { UnsavedFilesRefused } from './fileWrites';
import { isRefusedWrite, isSampleRowsRefusal, refusalLocation } from './newSubjectAreaWriter';

export const DELETE_TABLE_FILE_TITLE = 'Deleting the table file';

/**
 * The error when table files could not be deleted (#205). `applyEdit` gives no
 * reason, so the likely ones are named, not claimed. Said only when no file
 * was deleted.
 */
export function tableFileDeleteFailedMessage(shownPaths: readonly string[]): string {
  const what = shownPaths.length === 1 ? shownPaths[0] : `${shownPaths.length} table files`;
  return `ERD Studio couldn't delete ${what}, so no table file was deleted. ` +
    `Another program may have ${shownPaths.length === 1 ? 'it' : 'one of them'} open, or the folder may be read-only.`;
}

/** The same as a failure with its button: VS Code did not apply the edit, or the system refused it. */
export function tableFileDeleteRefused(shownPaths: readonly string[]): CommandFailure {
  return { title: DELETE_TABLE_FILE_TITLE, message: tableFileDeleteFailedMessage(shownPaths), buttons: [TRY_AGAIN_BUTTON] };
}

/** A DBML writer's bug, refused before anything was written: a refusal by class, but ours. */
function isWriterBug(err: unknown): boolean {
  return isSampleRowsRefusal(err) || (err instanceof DbmlEditRefused && err.reason === 'overlap');
}

/** Whether a delete failed for a reason in the user's own files or on their machine (never counted, or logged, as ours). */
export function isTheirsToFix(err: unknown): boolean {
  return err instanceof UnsavedFilesRefused || err instanceof AmbiguousTableName || (isRefusedWrite(err) && !isWriterBug(err))
    || classifyWriteFailure(err) !== 'other' || isFileBusy(err);
}

/**
 * A delete that threw. `tables` are the tables it was to delete, as the user
 * sees them, and `deleted` how many of their files are gone from the disk now.
 */
export function tableFileDeleteFailure(
  err: unknown,
  ctx: { tables: ReadonlyArray<{ name: string; shown: string }>; deleted: number; semanticRoot: string; workspaceRoot: string },
): CommandFailure {
  const title = DELETE_TABLE_FILE_TITLE;
  const { tables, deleted, workspaceRoot } = ctx;
  if (deleted > 0) {
    // The files went and something after that failed: trying again would find nothing to delete.
    const what = deleted === tables.length
      ? `${deleted === 1 ? 'the file was' : 'the files were'} deleted, but the diagrams and relationships that used ${deleted === 1 ? 'it' : 'them'} may not be up to date`
      : `only ${deleted} of ${tables.length} table files ${deleted === 1 ? 'was' : 'were'} deleted`;
    return oursFailure(title, 'while finishing the change', what, false);
  }
  const names = tables.length === 1 ? tables[0].name : 'one of these tables';
  const lead = tables.length === 1 ? `${tables[0].name}'s file wasn't deleted` : 'No table file was deleted';
  if (err instanceof UnsavedFilesRefused) {
    return {
      title,
      message: `${lead}: ${projectRelative(workspaceRoot, err.filePaths[0])} has unsaved changes. Save or revert it, then try again.`,
      buttons: [SHOW_FILE_BUTTON, TRY_AGAIN_BUTTON],
      target: err.filePaths[0],
    };
  }
  if (isRefusedWrite(err) && !isWriterBug(err)) {
    const at = refusalLocation(err, ctx.semanticRoot);
    const said = err instanceof UnreadableDbmlFileRefused
      ? `${err.file} has a mistake${err.line !== undefined ? ` on line ${err.line}` : ''}, and it may name ${names}. Fix it, then try again.`
      : err.message;
    return {
      title,
      message: `${lead}: ${said}`,
      buttons: [...(at ? [OPEN_FILE_BUTTON] : []), TRY_AGAIN_BUTTON],
      ...(at ? { target: at.filePath, ...(at.line !== undefined ? { line: at.line } : {}) } : {}),
    };
  }
  if (err instanceof AmbiguousTableName) return { title, message: `${lead}: ${err.message}`, buttons: [] };
  if (isFileBusy(err)) return tableFileDeleteRefused(tables.map((t) => t.shown));
  return knownCauseOrOurs(title, err, {
    doing: 'while making the change', outcome: 'no table file was deleted', retry: classifyWriteFailure(err) !== 'other', workspaceRoot,
  });
}

/**
 * Some of several files deleted one by one could not be (YAML tables): how
 * many went, and which did not. `total` counts every file of the delete.
 */
export function tableFilesPartlyDeleted(
  failed: ReadonlyArray<{ shown: string; err: unknown }>,
  total: number,
): CommandFailure {
  const title = DELETE_TABLE_FILE_TITLE;
  const deleted = total - failed.length;
  const list = failed.map((f) => f.shown).join(', ');
  const went = `Deleted ${deleted} of ${total} table files.`;
  const ambiguous = failed.find((f) => f.err instanceof AmbiguousTableName);
  if (failed.every((f) => isTheirsToFix(f.err))) {
    if (ambiguous) return { title, message: `${went} ${ambiguous.shown} was kept: ${(ambiguous.err as Error).message}`, buttons: [] };
    const one = failed.length === 1;
    return {
      title,
      message: `${went} ERD Studio couldn't delete ${list}: another program may have ${one ? 'it' : 'them'} open, or the folder may be read-only.`,
      buttons: [TRY_AGAIN_BUTTON],
    };
  }
  const doing = 'while deleting the files';
  return {
    title,
    message: `${went} ERD Studio hit a problem of its own deleting ${list}. This isn't something you did. Please send us a report.`,
    buttons: [SEND_FEEDBACK_BUTTON, TRY_AGAIN_BUTTON],
    doing,
  };
}
