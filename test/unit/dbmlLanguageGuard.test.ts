/**
 * The DBML language guard: `package.json` labels a `.dbml` file shaped like a
 * project file (`…/diagrams/x.dbml`, `…/tables/<schema>/x.dbml`,
 * `…/relationships/x.dbml`) in any folder, so a custom `erdStudio.semanticDir`
 * keeps its files away from extensions keyed on the `dbml` language. The guard
 * hands back to plain `dbml` the files only that shape labelled: neither under
 * a `.erd-studio` folder nor under the open project's semantic folder.
 */

import { describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';

import { guardDbmlLanguages, keepsProjectFileLanguage } from '../../src/providers/dbmlLanguageGuard';

interface FakeDoc { uri: { fsPath: string; scheme: string }; languageId: string }

const doc = (fsPath: string, languageId: string, scheme = 'file'): FakeDoc => ({ uri: { fsPath, scheme }, languageId });

function harness(open: FakeDoc[], setLanguage = vi.fn(async (d: FakeDoc, id: string) => { d.languageId = id; return d; })) {
  let listener: ((d: vscode.TextDocument) => void) | undefined;
  const disposed = vi.fn();
  const deps = {
    documents: () => open as unknown as vscode.TextDocument[],
    onDidOpen: (l: (d: vscode.TextDocument) => void) => { listener = l; return { dispose: disposed } as unknown as vscode.Disposable; },
    setLanguage: setLanguage as unknown as (d: vscode.TextDocument, id: string) => Thenable<unknown>,
  };
  return { deps, setLanguage, disposed, open: (d: FakeDoc) => listener!(d as unknown as vscode.TextDocument) };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('keepsProjectFileLanguage', () => {
  it('keeps a file under the open project\'s semantic folder, whatever it is called', () => {
    expect(keepsProjectFileLanguage('/p/datamodels/bronze/diagrams/purchasing.dbml', '/p/datamodels')).toBe(true);
    expect(keepsProjectFileLanguage('/p/datamodels/bronze/tables/sales/orders.dbml', '/p/datamodels')).toBe(true);
    expect(keepsProjectFileLanguage('/p/models/erd/gold/relationships/gold.dbml', '/p/models/erd')).toBe(true);
  });

  it('keeps a file under any .erd-studio folder (labelled so before the guard), in any case', () => {
    expect(keepsProjectFileLanguage('/q/.erd-studio/gold/diagrams/x.dbml', '/p/datamodels')).toBe(true);
    expect(keepsProjectFileLanguage('/q/.ERD-Studio/gold/diagrams/x.dbml', undefined)).toBe(true);
    expect(keepsProjectFileLanguage('C:\\q\\.erd-studio\\gold\\diagrams\\x.dbml', undefined)).toBe(true);
  });

  it('hands back a file outside both, or anywhere when no project is open', () => {
    expect(keepsProjectFileLanguage('/p/docs/diagrams/schema.dbml', '/p/datamodels')).toBe(false);
    expect(keepsProjectFileLanguage('/p/datamodels-old/gold/diagrams/x.dbml', '/p/datamodels')).toBe(false);
    expect(keepsProjectFileLanguage('/p/datamodels/gold/diagrams/x.dbml', undefined)).toBe(false);
    // The semantic folder itself is not a file in it.
    expect(keepsProjectFileLanguage('/p/datamodels', '/p/datamodels')).toBe(false);
  });

  it('compares without case where the file system does', () => {
    expect(keepsProjectFileLanguage('/P/DataModels/gold/diagrams/x.dbml', '/p/datamodels', 'win32')).toBe(true);
    expect(keepsProjectFileLanguage('/P/DataModels/gold/diagrams/x.dbml', '/p/datamodels', 'darwin')).toBe(true);
    expect(keepsProjectFileLanguage('/P/DataModels/gold/diagrams/x.dbml', '/p/datamodels', 'linux')).toBe(false);
  });
});

describe('guardDbmlLanguages', () => {
  it('hands back the open documents only the shape labelled, and keeps the project\'s own', async () => {
    const stray = doc('/p/docs/diagrams/schema.dbml', 'dbml-diagram');
    const own = doc('/p/datamodels/bronze/diagrams/purchasing.dbml', 'dbml-diagram');
    const ownTable = doc('/p/datamodels/bronze/tables/sales/orders.dbml', 'dbml-table');
    const plain = doc('/p/exports/sales.dbml', 'dbml');
    const other = doc('/p/docs/diagrams/readme.md', 'markdown');
    const h = harness([stray, own, ownTable, plain, other]);
    guardDbmlLanguages('/p/datamodels', h.deps);
    await flush();
    expect(h.setLanguage).toHaveBeenCalledTimes(1);
    expect(stray.languageId).toBe('dbml');
    expect(own.languageId).toBe('dbml-diagram');
    expect(ownTable.languageId).toBe('dbml-table');
    expect(plain.languageId).toBe('dbml');
  });

  it('checks each document opened later, and leaves untitled ones alone', async () => {
    const h = harness([]);
    guardDbmlLanguages('/p/datamodels', h.deps);
    const stray = doc('/p/other/relationships/r.dbml', 'dbml-relationships');
    const own = doc('/p/datamodels/gold/relationships/gold.dbml', 'dbml-relationships');
    const untitled = doc('Untitled-1', 'dbml-diagram', 'untitled');
    h.open(stray);
    h.open(own);
    h.open(untitled);
    await flush();
    expect(stray.languageId).toBe('dbml');
    expect(own.languageId).toBe('dbml-relationships');
    expect(untitled.languageId).toBe('dbml-diagram');
  });

  it('in a window with no project, hands back everything outside a .erd-studio folder', async () => {
    const stray = doc('/p/datamodels/gold/diagrams/x.dbml', 'dbml-diagram');
    const erd = doc('/p/.erd-studio/gold/diagrams/x.dbml', 'dbml-diagram');
    const h = harness([stray, erd]);
    guardDbmlLanguages(undefined, h.deps);
    await flush();
    expect(stray.languageId).toBe('dbml');
    expect(erd.languageId).toBe('dbml-diagram');
  });

  it('a language change VS Code refuses is swallowed, and disposing stops listening', async () => {
    const refuse = vi.fn(async () => { throw new Error('closed'); });
    const h = harness([doc('/p/docs/diagrams/schema.dbml', 'dbml-diagram')], refuse as never);
    const guard = guardDbmlLanguages('/p/datamodels', h.deps);
    await flush();
    expect(refuse).toHaveBeenCalledTimes(1);
    guard.dispose();
    expect(h.disposed).toHaveBeenCalled();
  });
});
