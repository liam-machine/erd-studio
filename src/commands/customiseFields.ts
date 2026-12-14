/**
 * Customise Fields… (`erdStudio.customiseFields`): open the project's field
 * list, `<semanticDir>/fields.yml`, in a text editor. The palette runs it,
 * and so does the Detail panel's "Customise fields" link (`openFieldsFile`).
 *
 * Writes nothing. With no file it opens an UNSAVED document at that path
 * holding the starting set (core's `renderFieldsText(STARTING_FIELD_LIST)`),
 * with commented-out examples of a team's own fields (personal data among them),
 * so Save puts it where ERD Studio reads it, and closing it unsaved leaves
 * the project as it was. ERD Studio never writes fields.yml itself.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { FIELDS_FILE_NAME, STARTING_FIELD_LIST, renderFieldsText } from '@erd-studio/core';

import { classifyWriteFailure } from '../services/commandErrors';
import { oursFailure, writeFailure, type CommandFailure } from '../services/diagramCommandErrors';
import { log } from '../services/logger';
import { showCommandFailure } from './commandFailure';

export const CUSTOMISE_FIELDS_COMMAND = 'erdStudio.customiseFields';
export const CUSTOMISE_FIELDS_TITLE = 'Customise Fields';

/** What the command needs from VS Code, injectable for tests. */
export interface CustomiseFieldsDeps {
  openTextDocument(uri: vscode.Uri): Thenable<vscode.TextDocument>;
  showTextDocument(document: vscode.TextDocument, options?: vscode.TextDocumentShowOptions): Thenable<vscode.TextEditor>;
  showErrorMessage(message: string): Thenable<unknown>;
  /** The untitled-document Uri that saves to `filePath`. */
  untitledUri(filePath: string): vscode.Uri;
  /**
   * Show a failure with its buttons (#335); `retry` runs the command again.
   * Default: `showCommandFailure`, which also counts it.
   */
  showFailure?(failure: CommandFailure, err: unknown, retry: () => unknown): void;
}

const DEFAULT_DEPS: CustomiseFieldsDeps = {
  openTextDocument: (uri) => vscode.workspace.openTextDocument(uri),
  showTextDocument: (document, options) => vscode.window.showTextDocument(document, options),
  showErrorMessage: (message) => vscode.window.showErrorMessage(message),
  untitledUri: (filePath) => vscode.Uri.file(filePath).with({ scheme: 'untitled' }),
  showFailure: (failure, err, retry) => showCommandFailure(failure, err, { retry }),
};

/**
 * Examples of fields of a team's own, as comments inside the list they belong
 * to, so taking out the `#` is all it takes to use one (#385). Comments only:
 * the text still reads back as exactly the starting set.
 */
export const TABLE_FIELD_EXAMPLES = [
  '  # Fields of your own. To use one, take out the # at the start of its lines.',
  '  # - key: owner',
  '  #   label: Owner',
  '  #   type: value',
  '  #   guidance: The team that owns this table, e.g. crm-team.',
  '  # - key: sensitivity',
  '  #   label: Sensitivity',
  '  #   type: choice',
  '  #   values: [public, internal, confidential, restricted]',
  '  #   filled_by: people',
].join('\n');

export const COLUMN_FIELD_EXAMPLES = [
  '  # Personal data (GDPR): whether a column holds it, what kind, and how to process it.',
  '  # To use these, take out the # at the start of their lines, and change the values to suit.',
  '  # - key: pii',
  '  #   label: Personal data',
  '  #   type: yes-no',
  '  #   guidance: Whether this column holds data about a person who could be identified.',
  '  # - key: pii_category',
  '  #   label: Kind of personal data',
  '  #   type: choice',
  '  #   values: [name, email, phone, address, date_of_birth, gender, national_id, financial, health, other]',
  '  #   guidance: What kind of personal data the column holds. Leave it out when it holds none.',
  '  # - key: pii_treatment',
  '  #   label: How to process it',
  '  #   type: choice',
  '  #   values: [mask, pseudonymise, anonymise, encrypt, exclude, keep]',
  '  #   guidance: How every pipeline, report and assistant must treat this column\'s values.',
  '  #   filled_by: people',
].join('\n');

/**
 * An example of a project's own data types, as comments after both lists
 * (#421). Comments only: the text still reads back as exactly the starting set.
 */
export const DATA_TYPE_EXAMPLES = [
  '# The data types a column can be given, in place of the built-in list: a name the',
  '# type list shows, then the type written to the table file. To use them, take out',
  '# the "# " at the start of the lines below (the # and one space), and change them',
  '# to suit. A type with a colon and a space in it needs quotes, as on the last line.',
  '# data_types:',
  '#   short_string: varchar(10)',
  '#   long_string: varchar(255)',
  '#   money: decimal(18,2)',
  '#   address: "struct<street: string, city: string>"',
].join('\n');

/**
 * The starting set as a fields.yml, the text an unsaved fields.yml opens
 * with: core's rendering, plus the examples above at the end of each list and the
 * data types example last.
 */
export function startingFieldsText(): string {
  const text = renderFieldsText(STARTING_FIELD_LIST).replace(/\n*$/, '\n');
  const columnsAt = text.indexOf('\ncolumns:\n');
  if (columnsAt < 0) return `${text}${TABLE_FIELD_EXAMPLES}\n${COLUMN_FIELD_EXAMPLES}\n${DATA_TYPE_EXAMPLES}\n`;
  return `${text.slice(0, columnsAt + 1)}${TABLE_FIELD_EXAMPLES}\n${text.slice(columnsAt + 1)}${COLUMN_FIELD_EXAMPLES}\n${DATA_TYPE_EXAMPLES}\n`;
}

/**
 * Open `<semanticRoot>/fields.yml`, or an unsaved document at that path
 * holding the starting set. Resolves to what was opened (`'file'`,
 * `'untitled'`) or `'failed'` (already reported to the user).
 */
export async function customiseFields(
  semanticRoot: string,
  deps: CustomiseFieldsDeps = DEFAULT_DEPS,
): Promise<'file' | 'untitled' | 'failed'> {
  const filePath = path.join(semanticRoot, FIELDS_FILE_NAME);
  let kind: 'file' | 'missing' | 'other';
  try {
    kind = fs.statSync(filePath).isFile() ? 'file' : 'other';
  } catch {
    kind = 'missing';
  }
  try {
    if (kind === 'other') {
      await deps.showErrorMessage(`Customise Fields: ${FIELDS_FILE_NAME} in ${path.basename(semanticRoot)} is not a file. Remove it or rename it, then try again.`);
      return 'failed';
    }
    if (kind === 'file') {
      const document = await deps.openTextDocument(vscode.Uri.file(filePath));
      await deps.showTextDocument(document, { preview: false });
      return 'file';
    }
    // An untitled document with the file's path: Save writes it there, without asking where.
    const document = await deps.openTextDocument(deps.untitledUri(filePath));
    const editor = await deps.showTextDocument(document, { preview: false });
    // Run twice before saving: the same unsaved document comes back; fill it once.
    if (document.getText() === '') {
      await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), startingFieldsText()));
    }
    return 'untitled';
  } catch (err) {
    log.error('[ERD Studio] Customise Fields failed:', err);
    // A folder ERD Studio may not use, or a full disk, is the user's to fix, said in words (with the
    // folder); anything else is ours, never the exception's text, which goes in Send Feedback's report (#335).
    const doing = `while opening ${FIELDS_FILE_NAME}`;
    const failure = classifyWriteFailure(err) === 'other'
      ? oursFailure(CUSTOMISE_FIELDS_TITLE, doing, 'nothing was created', false)
      : writeFailure(CUSTOMISE_FIELDS_TITLE, err, {
        workspaceRoot: path.dirname(semanticRoot), target: filePath, doing, outcome: 'Nothing was created.', retry: true,
      });
    (deps.showFailure ?? DEFAULT_DEPS.showFailure!)(failure, err, () => customiseFields(semanticRoot, deps));
    return 'failed';
  }
}
