/**
 * Keeps the DBML project-file languages on the project's own files.
 *
 * `package.json` gives a `.dbml` file the `dbml-diagram`, `dbml-table` or
 * `dbml-relationships` language by the shape of its path, in any folder
 * (`…/<layer>/diagrams/x.dbml`, `…/<layer>/tables/<schema>/x.dbml`,
 * `…/<layer>/relationships/x.dbml`), so a project whose `erdStudio.semanticDir`
 * is not `.erd-studio` gets them too. That matters beyond icons: an extension
 * keyed on the `dbml` language (a DBML language extension that checks every
 * opened file, following a diagram's `use` lines into every table file) never
 * sees ERD Studio's files, and a large diagram no longer holds the extension
 * host while it does.
 *
 * VS Code labels a file before any extension sees it, which is why the shape is
 * in `package.json`. A glob cannot tell an ERD Studio folder from any other
 * folder called `diagrams` or `tables`, so this hands a file the shape alone
 * labelled back to plain `dbml` when it opens: one that is neither under a
 * `.erd-studio` folder (labelled so before this guard) nor under the open
 * project's semantic folder. Its other extensions then see it as before.
 *
 * Writes nothing: a language mode is the editor's, not the file's.
 */

import * as path from 'path';
import * as vscode from 'vscode';

import { createLogger } from '../services/logger';
import { pathKey } from '../services/pathKey';
import { DBML_KIND_LANGUAGE_IDS } from './dbmlFileKinds';

const guardLog = createLogger('dbml');

const KIND_LANGUAGE_IDS: ReadonlySet<string> = new Set(Object.values(DBML_KIND_LANGUAGE_IDS));

/** A folder named `.erd-studio` (any case, as VS Code's patterns match) anywhere in the path. */
const ERD_STUDIO_FOLDER = /(^|[\\/])\.erd-studio[\\/]/i;

/**
 * Whether a file VS Code gave a DBML project-file language keeps it: it sits
 * under a `.erd-studio` folder, or under `semanticRoot` (the open project's
 * semantic folder; undefined in a window with no project). Pure.
 */
export function keepsProjectFileLanguage(filePath: string, semanticRoot: string | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (ERD_STUDIO_FOLDER.test(filePath)) return true;
  if (!semanticRoot) return false;
  const rel = path.relative(pathKey(semanticRoot, platform), pathKey(filePath, platform));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** What the guard reads and changes (VS Code's, by default; tests pass their own). */
export interface DbmlLanguageGuardDeps {
  documents?: () => readonly vscode.TextDocument[];
  onDidOpen?: (listener: (document: vscode.TextDocument) => void) => vscode.Disposable;
  setLanguage?: (document: vscode.TextDocument, languageId: string) => Thenable<unknown>;
}

/**
 * Hand every open and later-opened document that only the path shape labelled
 * back to plain `dbml`. Call it once the semantic folder is known (or with
 * `undefined` in a window with no project), so a project file is never handed
 * back while the root is still unknown.
 */
export function guardDbmlLanguages(semanticRoot: string | undefined, deps: DbmlLanguageGuardDeps = {}): vscode.Disposable {
  const documents = deps.documents ?? (() => vscode.workspace.textDocuments);
  const onDidOpen = deps.onDidOpen ?? ((listener) => vscode.workspace.onDidOpenTextDocument(listener));
  const setLanguage = deps.setLanguage ?? ((document, languageId) => vscode.languages.setTextDocumentLanguage(document, languageId));
  const check = (document: vscode.TextDocument): void => {
    try {
      if (!KIND_LANGUAGE_IDS.has(document.languageId) || document.uri.scheme === 'untitled') return;
      if (keepsProjectFileLanguage(document.uri.fsPath, semanticRoot)) return;
      guardLog.debug(`${document.uri.fsPath} is not in this project's ERD Studio folder: opened as plain DBML`);
      Promise.resolve(setLanguage(document, 'dbml')).catch((err: unknown) => {
        guardLog.debug(`Could not open ${document.uri.fsPath} as plain DBML: ${err instanceof Error ? err.message : String(err)}`);
      });
    } catch {
      // A language mode is never worth breaking an open over.
    }
  };
  for (const document of documents()) check(document);
  return onDidOpen(check);
}
