/**
 * Open a table file (`.yml` or `.dbml`) in a text editor, with the cursor on
 * the line its YAML or DBML error was reported on. Shared by the canvas's `openModelFile`
 * message and the one-per-broken-file warning notification. Writes nothing.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { DBML_TABLE_QUOTE_HINT_CODES } from '@erd-studio/core';
import type { TableFileError, TableFileErrorKind } from '../services/logicalModelService';
import { OPEN_FILE_BUTTON, SEND_FEEDBACK_BUTTON, feedbackPrefill, projectRelative, showErrorWithActions } from '../services/commandErrors';
import { isSampleRowsRefusal, refusalLocation, type RefusedWrite } from '../services/newSubjectAreaWriter';
import { log } from '../services/logger';
import { telemetry } from '../services/telemetryService';
import { dbmlFileStem, isNoTableError, noTableAdvice } from '../services/tableFileNoTable';
import { TABLE_NAME_PATTERN } from '../types/naming';

/** Open `filePath`, placing the cursor at the 1-based `line` / `column` when given (in `viewColumn`, else the active one). */
export async function openTableFileAt(filePath: string, line?: number, column?: number, viewColumn?: vscode.ViewColumn): Promise<void> {
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
  const options: vscode.TextDocumentShowOptions = { preview: false, ...(viewColumn !== undefined ? { viewColumn } : {}) };
  if (line !== undefined && line >= 1) {
    const lineIndex = Math.min(line - 1, Math.max(document.lineCount - 1, 0));
    const character = column !== undefined && column >= 1 ? column - 1 : 0;
    const position = new vscode.Position(lineIndex, character);
    options.selection = new vscode.Range(position, position);
  }
  await vscode.window.showTextDocument(document, options);
}

/**
 * A refusal's buttons on a command's message: Send Feedback first when it is
 * ERD Studio's own bug (the sample-rows safety net, #409; its words say so),
 * then Open File when it names a file. `title` names the command in the report.
 * Called once per refusal shown, so it also counts one of ours in usage
 * telemetry (`commandFailedOurs`, as any command failure of ours): a refused
 * write is otherwise not a failure.
 */
export function refusalActions(
  title: string,
  err: RefusedWrite,
  location: { filePath: string; line?: number } | undefined,
): Record<string, () => unknown> {
  if (isSampleRowsRefusal(err)) telemetry.error('commandFailedOurs');
  return {
    ...(isSampleRowsRefusal(err)
      ? { [SEND_FEEDBACK_BUTTON]: () => vscode.commands.executeCommand('erdStudio.reportBug', feedbackPrefill(title, 'while writing the change', err)) }
      : {}),
    ...(location ? { [OPEN_FILE_BUTTON]: () => openTableFileAt(location.filePath, location.line) } : {}),
  };
}

/**
 * A command's refused write (§4.7 of docs/plans/native-dbml-storage.md): a
 * modal with the refusal's own sentence and `outcome`, naming the file (and
 * line) it points at, with Open File there ({@link refusalActions}, with Send
 * Feedback for a refusal that is ours). `refusalLocation` is the one answer
 * for where a refusal points, shared with Import from dbt and Import DBML.
 */
export function showRefusedWrite(
  title: string,
  err: RefusedWrite,
  where: { semanticRoot: string; workspaceRoot: string; outcome: string },
): void {
  const location = refusalLocation(err, where.semanticRoot);
  const file = location
    ? `${projectRelative(where.workspaceRoot, location.filePath)}${location.line !== undefined ? `, line ${location.line}` : ''}`
    : undefined;
  showErrorWithActions(
    (message, ...items) => vscode.window.showErrorMessage(message, { modal: true, ...(file ? { detail: `File: ${file}` } : {}) }, ...items),
    `${title}: ${err.message} ${where.outcome}`,
    refusalActions(title, err, location),
    (choice, failure) => {
      log.error(`[ERD Studio] ${title}: "${choice}" failed:`, failure);
      telemetry.error('loggedErrorAtFailureAction');
      void vscode.window.showErrorMessage(`${title}: could not open ${file ?? 'the file'}. It may have been moved or deleted.`);
    },
  );
}

/** The tip for each of ERD Studio's own DBML table-file rules (`structure:<rule>` codes). */
const DBML_STRUCTURE_TIPS: Readonly<Record<string, string>> = {
  'structure:notOneTable': 'Tip: a table file holds exactly one Table. Move any other Table to its own file.',
  'structure:nameMismatch': "Tip: name the Table as its file, or rename the file to the Table's name and choose Update, so its diagrams and relationships follow.",
  'structure:unsupportedElement': 'Tip: a table file holds one Table and nothing else. Remove the Project, TableGroup or Note block, or move a Records block into its Table.',
  'structure:metadataTarget': 'Tip: a Metadata block names a table or column this file does not declare. Rename or remove the block.',
};

/**
 * The one tip the notification gives, tailored to what went wrong. For a DBML
 * table file the `code` decides: the quote advice only for an unquoted value
 * (`DBML_TABLE_QUOTE_HINT_CODES`), and each `structure:<rule>` its own fix.
 */
export function tableFileErrorTip(kind: TableFileErrorKind, mergeConflict?: boolean, code?: string): string {
  if (mergeConflict) {
    return 'Tip: keep one side of each conflict, save, then git add the file.';
  }
  switch (kind) {
    case 'yamlIndent':
      return 'Tip: indent with spaces, not tabs, and line up keys at the same level.';
    case 'yamlDuplicateKey':
      return 'Tip: a key appears twice in the same block — keep one.';
    case 'yamlStructure':
      return 'Tip: the file must be one YAML document — no --- separators or ``` code fences.';
    case 'read':
      return 'Tip: check the file still exists and that VS Code can read it.';
    case 'dbmlSyntax':
      return 'Tip: check the DBML syntax on that line (a missing bracket, quote or brace).';
    case 'dbmlInvalid':
      return code !== undefined && DBML_TABLE_QUOTE_HINT_CODES.has(code)
        ? "Tip: quote the value, as in grain: 'One row per order line'."
        : 'Tip: fix the DBML on that line.';
    case 'dbmlStructure':
      if (code !== undefined && DBML_STRUCTURE_TIPS[code]) return DBML_STRUCTURE_TIPS[code];
      return code !== undefined && !code.startsWith('structure:')
        ? 'Tip: fix the DBML on that line.'
        : 'Tip: a table file holds exactly one Table, named as its file, and no Project, TableGroup or Note.';
    case 'yamlScalar':
    case 'yamlOther':
    default:
      return 'Tip: put double quotes around text that contains ": ".';
  }
}

/**
 * The tip for a `.dbml` table file with no Table in it yet (#416): write the
 * Table its path asks for, or delete the file. Never "move any other Table",
 * which is for a file with two or more.
 */
export function noTableTip(filePath: string, schema?: string): string {
  const advice = noTableAdvice(dbmlFileStem(filePath), schema);
  return `Tip: ${advice.charAt(0).toUpperCase()}${advice.slice(1)}.`;
}

/**
 * What stands between a mismatched table file and its Table's name (#489):
 * `free`, `taken` by another table, or `no` (not a table name, or the files
 * that point at it would not follow a rename).
 */
export type DeclaredNameState = 'free' | 'taken' | 'no';

/**
 * The notification for a `.dbml` file whose Table has another name (#489).
 * Valid DBML, so never called a DBML error: both names, and only the ways
 * out that work.
 */
function nameMismatchNotice(filePath: string, declared: string, line: number | undefined, state: DeclaredNameState): string {
  const stem = dbmlFileStem(filePath);
  const at = line !== undefined ? ` on line ${line}` : '';
  const keepable = TABLE_NAME_PATTERN.test(stem);
  const fix = state === 'free'
    ? keepable
      ? `To keep "${stem}", change the name${at}. To call it "${declared}", rename the file and choose Update.`
      : `Rename the file to ${declared}.dbml, and choose Update if asked.`
    : `${state === 'taken' ? `Another table is already called "${declared}". ` : ''}${keepable
      ? `Change the name${at} to "${stem}".`
      : `Give the file and the Table${at} the same new name.`}`;
  return `${path.basename(filePath)} holds a table called "${declared}". A table and its file must have the same name, so it can't be shown on the diagram. ${fix}`;
}

/** The notification text for a model file that exists but cannot be read. */
export function tableFileErrorNotice(
  error: Pick<TableFileError, 'filePath' | 'kind' | 'line' | 'mergeConflict' | 'readable' | 'key' | 'code' | 'noTable' | 'schema' | 'declared'>,
  declaredName: DeclaredNameState = 'free',
): string {
  const base = path.basename(error.filePath);
  if (error.declared !== undefined) return nameMismatchNotice(error.filePath, error.declared, error.line, declaredName);
  if (isNoTableError(error)) {
    // A file started by hand, not a broken one (#416): say what is missing and how it is named.
    const advice = noTableAdvice(dbmlFileStem(error.filePath), error.schema);
    return `${base} has no Table in it yet, so it isn't shown on the diagram. ${advice.charAt(0).toUpperCase()}${advice.slice(1)}.`;
  }
  if (error.readable) {
    // The model IS on the diagram (#164); only writing to it is held back.
    const what = error.key ? `"${error.key}" is written twice` : 'A key is written twice';
    const where = error.line !== undefined ? ` (line ${error.line})` : '';
    return `${base}: ${what} in the same block${where}. ERD Studio uses the last one, ` +
      "but can't change this table until you remove the other copy.";
  }
  const tip = tableFileErrorTip(error.kind, error.mergeConflict, error.code);
  if (error.kind === 'read') {
    return `${base} couldn't be read and can't be shown on the diagram. ${tip}`;
  }
  const where = error.line !== undefined ? ` on line ${error.line}` : '';
  if (error.mergeConflict) {
    return `${base} has an unresolved git merge conflict${where} and can't be shown on the diagram. ${tip}`;
  }
  const format = error.kind.startsWith('dbml') ? 'DBML' : 'YAML';
  return `${base} has a ${format} error${where} and can't be shown on the diagram. ${tip}`;
}

/** Renames a mismatched table file to its Table's name (#489). */
export const RENAME_FILE_BUTTON = 'Rename File';

/**
 * Rename `error`'s file to its Table's name, as an F2 in the Explorer does.
 * Deliberately not `applyFileWrites`, which marks a rename as ERD Studio's
 * own: this one must reach the Explorer-move listener, whose question and
 * plan make every reference follow. The file is only opened when it changed
 * since the warning, or the name was taken meanwhile.
 */
async function renameFileToItsTable(error: TableFileError, declared: string, stillDeclares: () => boolean): Promise<void> {
  const target = path.join(path.dirname(error.filePath), `${declared}.dbml`);
  if (!stillDeclares() || fs.existsSync(target)) return openTableFileAt(error.filePath, error.line, error.column);
  const edit = new vscode.WorkspaceEdit();
  edit.renameFile(vscode.Uri.file(error.filePath), vscode.Uri.file(target), { overwrite: false });
  if (!(await vscode.workspace.applyEdit(edit))) {
    void vscode.window.showErrorMessage(`VS Code could not rename ${path.basename(error.filePath)} to ${declared}.dbml. Rename it in the Explorer, then choose Update.`);
  }
}

/**
 * Show one non-blocking warning for a broken model file, whose **Open file**
 * opens it at the error, and for a file whose Table has another name, free to
 * take, **Rename File** ({@link renameFileToItsTable}). Never throws; the
 * returned promise is not meant to be awaited by the caller.
 */
export function notifyTableFileError(
  error: TableFileError,
  mismatch?: { state: DeclaredNameState; stillDeclares: () => boolean },
): void {
  const { declared } = error;
  const buttons = declared !== undefined && mismatch?.state === 'free' ? [RENAME_FILE_BUTTON, 'Open file'] : ['Open file'];
  void Promise.resolve(vscode.window.showWarningMessage(tableFileErrorNotice(error, mismatch?.state), ...buttons))
    .then((choice) => {
      if (choice === RENAME_FILE_BUTTON && declared !== undefined && mismatch) {
        return renameFileToItsTable(error, declared, mismatch.stillDeclares);
      }
      if (choice === 'Open file') {
        return openTableFileAt(error.filePath, error.line, error.column);
      }
      return undefined;
    })
    .catch((err: unknown) => {
      log.error('[ERD Studio] Could not open model file:', err);
    });
}

/** workspaceState key: file path → the `mtime:size` it had when it was last warned about. */
export const TABLE_FILE_WARNED_KEY = 'erdStudio.modelFileErrorsWarned';

/** Most files remembered; the oldest are forgotten first. */
const MAX_WARNED_FILES = 200;

/**
 * Whether to warn about a broken model file now (#164): yes unless it was
 * warned about in an earlier session and has not changed since — a user who
 * did not write the file, or never opens a diagram, would otherwise dismiss
 * the same warning on every window. Records the file as warned about.
 * Usage telemetry is not gated by this: the file is still wrong.
 */
export function shouldWarnAboutTableFile(state: vscode.Memento, filePath: string): boolean {
  let signature: string;
  try {
    const stat = fs.statSync(filePath);
    signature = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return true;
  }
  const warned = { ...(state.get<Record<string, string>>(TABLE_FILE_WARNED_KEY) ?? {}) };
  if (warned[filePath] === signature) {
    return false;
  }
  delete warned[filePath];
  warned[filePath] = signature;
  const paths = Object.keys(warned);
  for (const old of paths.slice(0, Math.max(0, paths.length - MAX_WARNED_FILES))) {
    delete warned[old];
  }
  void Promise.resolve(state.update(TABLE_FILE_WARNED_KEY, warned)).catch((err: unknown) => {
    log.error('[ERD Studio] Could not remember a model file warning:', err);
  });
  return true;
}
