/**
 * The one-per-broken-file notification and the "open at the error" helper
 * shared by it and the canvas's openModelFile message (#110).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as vscode from 'vscode';

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createMockMemento } from '../__mocks__/vscode';
import {
  TABLE_FILE_WARNED_KEY, tableFileErrorNotice, notifyTableFileError, openTableFileAt, shouldWarnAboutTableFile,
} from '../../src/commands/openModelFile';

afterEach(() => vi.restoreAllMocks());

describe('tableFileErrorNotice', () => {
  const at = (kind: Parameters<typeof tableFileErrorNotice>[0]['kind'], line?: number) =>
    tableFileErrorNotice({ filePath: '/p/.erd-studio/logical-models/dim_x.yml', kind, line });

  it('names the file, the line and a tip about quoting for a scalar error', () => {
    expect(at('yamlScalar', 4)).toBe(
      'dim_x.yml has a YAML error on line 4 and can\'t be shown on the diagram. Tip: put double quotes around text that contains ": ".',
    );
  });

  it('tailors the tip by kind', () => {
    expect(at('yamlIndent', 2)).toContain('spaces, not tabs');
    expect(at('yamlDuplicateKey', 2)).toContain('a key appears twice');
    expect(at('yamlStructure', 1)).toContain('one YAML document');
    expect(at('read')).toBe(
      "dim_x.yml couldn't be read and can't be shown on the diagram. Tip: check the file still exists and that VS Code can read it.",
    );
    expect(at('yamlOther')).toBe(
      'dim_x.yml has a YAML error and can\'t be shown on the diagram. Tip: put double quotes around text that contains ": ".',
    );
  });

  it('names an unresolved git merge conflict and how to resolve it (#145)', () => {
    expect(tableFileErrorNotice({
      filePath: '/p/.erd-studio/logical-models/dim_x.yml', kind: 'yamlOther', line: 3, mergeConflict: true,
    })).toBe(
      "dim_x.yml has an unresolved git merge conflict on line 3 and can't be shown on the diagram. "
        + 'Tip: keep one side of each conflict, save, then git add the file.',
    );
  });
});

describe('a table file whose Table has another name (#489)', () => {
  const error = (file = 'fct_order', declared = 'fct_orders') => ({
    name: file, filePath: `/p/.erd-studio/gold/tables/gold/${file}.dbml`, kind: 'dbmlStructure' as const, code: 'structure:nameMismatch', line: 2, message: 'm', declared,
  });
  const held = `fct_order.dbml holds a table called "fct_orders". A table and its file must have the same name, so it can't be shown on the diagram. `;

  it('names both, and only the ways out that work', () => {
    expect(tableFileErrorNotice(error())).toBe(`${held}To keep "fct_order", change the name on line 2. To call it "fct_orders", rename the file and choose Update.`);
    expect(tableFileErrorNotice(error(), 'taken')).toBe(`${held}Another table is already called "fct_orders". Change the name on line 2 to "fct_order".`);
    expect(tableFileErrorNotice(error(), 'no')).toBe(`${held}Change the name on line 2 to "fct_order".`);
    // A copy's file name is not a table name to keep.
    expect(tableFileErrorNotice(error('fct_order copy', 'fct_return'))).toMatch(/ Rename the file to fct_return\.dbml, and choose Update if asked\.$/);
    expect(tableFileErrorNotice(error('fct_order copy', 'fct_order'), 'taken')).toMatch(/ Another table is already called "fct_order"\. Give the file and the Table on line 2 the same new name\.$/);
  });

  it('offers Rename File only when the name is free, and just opens a file changed since', async () => {
    const show = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Rename File' as never);
    vi.spyOn(vscode.workspace, 'openTextDocument').mockResolvedValue({ lineCount: 20 } as never);
    const open = vi.spyOn(vscode.window, 'showTextDocument').mockResolvedValue(undefined as never);
    const applyEdit = vi.spyOn(vscode.workspace, 'applyEdit');
    notifyTableFileError(error(), { state: 'free', stillDeclares: () => false });
    expect(show.mock.calls[0].slice(1)).toEqual(['Rename File', 'Open file']);
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    expect(applyEdit).not.toHaveBeenCalled();
    show.mockResolvedValue(undefined);
    notifyTableFileError(error(), { state: 'taken', stillDeclares: () => true });
    expect(show.mock.calls[1].slice(1)).toEqual(['Open file']);
  });
});

describe('openTableFileAt / notifyTableFileError', () => {
  it('puts the cursor on the 1-based line and column', async () => {
    vi.spyOn(vscode.workspace, 'openTextDocument').mockResolvedValue({ lineCount: 20 } as never);
    const show = vi.spyOn(vscode.window, 'showTextDocument').mockResolvedValue(undefined as never);
    await openTableFileAt('/p/x.yml', 4, 3);
    const options = show.mock.calls[0][1] as { selection: { start: { line: number; character: number } } };
    expect(options.selection.start).toMatchObject({ line: 3, character: 2 });
  });

  it('opens the file when the user picks Open file, without blocking the caller', async () => {
    let pick: (v: string) => void = () => {};
    vi.spyOn(vscode.window, 'showWarningMessage').mockReturnValue(new Promise((r) => { pick = r as never; }) as never);
    const open = vi.spyOn(vscode.workspace, 'openTextDocument').mockResolvedValue({ lineCount: 20 } as never);
    vi.spyOn(vscode.window, 'showTextDocument').mockResolvedValue(undefined as never);

    notifyTableFileError({ name: 'x', filePath: '/p/x.yml', kind: 'yamlScalar', line: 2, message: 'm' });
    expect(open).not.toHaveBeenCalled();
    pick('Open file');
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
  });
});

describe('a key written twice in a file that is still read (#164)', () => {
  it('says the model is shown with the last value, and what to remove', () => {
    expect(tableFileErrorNotice({
      filePath: '/p/.erd-studio/logical-models/dim_x.yml', kind: 'yamlDuplicateKey', line: 6, readable: true, key: 'description',
    })).toBe(
      'dim_x.yml: "description" is written twice in the same block (line 6). ERD Studio uses the last one, '
        + "but can't change this table until you remove the other copy.",
    );
  });
});

describe('shouldWarnAboutTableFile (#164)', () => {
  let dir: string;
  let file: string;
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  function setUp(): void {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-warned-'));
    file = path.join(dir, 'dim_x.yml');
    fs.writeFileSync(file, 'name: dim_x\ndescription: a\ndescription: b\n');
  }

  it('warns once, then not again in a later session while the file is unchanged', () => {
    setUp();
    const state = createMockMemento();
    expect(shouldWarnAboutTableFile(state as unknown as vscode.Memento, file)).toBe(true);
    // A restart: a new service, the same workspaceState.
    expect(shouldWarnAboutTableFile(state as unknown as vscode.Memento, file)).toBe(false);
    expect(Object.keys(state.get(TABLE_FILE_WARNED_KEY) as object)).toEqual([file]);
  });

  it('warns again once the file has changed, even if it is still broken', () => {
    setUp();
    const state = createMockMemento();
    shouldWarnAboutTableFile(state as unknown as vscode.Memento, file);
    fs.writeFileSync(file, 'name: dim_x\ndescription: a\ndescription: bb\n');
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(file, later, later);
    expect(shouldWarnAboutTableFile(state as unknown as vscode.Memento, file)).toBe(true);
    expect(shouldWarnAboutTableFile(state as unknown as vscode.Memento, file)).toBe(false);
  });
});

