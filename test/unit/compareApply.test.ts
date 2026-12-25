/**
 * Compare's buttons on the host, over the showcase in both storages:
 * `applyCompareChanges` changes the design in one edit with Undo and compares
 * again, `requestDbtChanges` writes the request and never a dbt file.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TableLibraryService } from '../../src/services/logicalModelService';
import { COMPARE_NOTHING_TO_CHANGE_MESSAGE } from '../../src/providers/SemanticEditorProvider';
import type { DiscrepancyReport } from '../../src/types/discrepancy';
import { DBT_FIXTURES } from './helpers/dbtFixtures';
import { telemetry } from '../../src/services/telemetryService';
import { SHOWCASE, compare, copyFixture, errorsOf } from './syncPlanApply.harness';

type Posted = { type: string; payload?: any };

/** Every file under `dir`, by relative path. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (at: string): void => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name);
      if (entry.isDirectory()) walk(file); else out.set(path.relative(dir, file), fs.readFileSync(file, 'utf-8'));
    }
  };
  walk(dir);
  return out;
}

const differing = (report: DiscrepancyReport): string[] => [
  ...report.models.flatMap((m) => m.columns.filter((c) => c.status !== 'matched').map((c) => `${m.name}.${c.name} ${c.status}`)),
  ...report.relationships.filter((r) => r.status !== 'matched').map((r) => `${r.fromModel}.${r.fromColumn} ${r.status}`),
].sort();

describe.each(DBT_FIXTURES)('Compare changes the design (%s storage)', (storage) => {
  let root: string;
  let applied: number;

  beforeEach(() => {
    root = copyFixture(storage, fs.realpathSync(os.tmpdir()));
    applied = 0;
    const real = vscode.workspace.applyEdit;
    vi.spyOn(vscode.workspace, 'applyEdit').mockImplementation(async (edit) => {
      applied++;
      return real(edit);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    (vscode.workspace.textDocuments as unknown[]).length = 0;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const open = async () => {
    const opened = await compare(root, SHOWCASE[storage]);
    const posted = (): Posted[] => opened.panel._postedMessages as Posted[];
    const last = (type: string) => posted().filter((m) => m.type === type).at(-1)?.payload;
    return {
      ...opened,
      last,
      press: async (message: Posted) => {
        opened.panel._postedMessages.length = 0;
        await opened.panel._simulateMessage(message);
      },
      reported: () => vi.waitFor(() => {
        const report = last('discrepancyReport') as DiscrepancyReport | undefined;
        expect(report).toBeTruthy();
        return report!;
      }, { timeout: 8000, interval: 10 }),
    };
  };
  const columnsOf = (table: string) => new TableLibraryService(root, '.erd-studio').getTable(table)!.columns!;
  const take = (...keys: string[]): Posted => ({ type: 'applyCompareChanges', payload: { kind: 'take', keys } });
  const remove = (...keys: string[]): Posted => ({ type: 'applyCompareChanges', payload: { kind: 'remove', keys } });

  it('adds every dbt-only column in one edit, offers Undo, and compares again', async () => {
    const { report, press, reported, last, panel } = await open();
    const before = differing(report);
    const dbt = snapshot(path.join(root, 'models'));
    const keys = report.models.flatMap((m) => m.columns.filter((c) => c.status === 'missing').map((c) => `col:${m.name}:${c.name}`));
    expect(keys.length).toBeGreaterThan(1);

    await press(take(...keys));

    expect(errorsOf(panel)).toEqual([]);
    expect(applied).toBe(1);
    expect(last('itemsRemoved')).toMatchObject({ message: `Added ${keys.length} columns to your design.`, files: 0 });
    for (const key of keys) {
      const [, table, column] = key.split(':');
      const held = columnsOf(table).find((c) => c.name === column)!;
      const inDbt = report.models.find((m) => m.name === table)!.columns.find((c) => c.name === column)!;
      expect(held.dataType, key).toBe(inDbt.targetDataType ?? '');
    }
    expect(differing(await reported())).toEqual(before.filter((d) => !d.endsWith(' missing')));
    expect(snapshot(path.join(root, 'models'))).toEqual(dbt);
  });

  it('Undo is one undo of the diagram', async () => {
    const { report, press, reported, last, panel } = await open();
    const before = differing(report);
    await press(take('col:dim_customer:segment'));
    expect(last('itemsRemoved').message).toBe('Added 1 column to your design.');
    expect(differing(await reported())).not.toEqual(before);

    const { id } = last('itemsRemoved');
    const undone: string[] = [];
    vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(async (command: string) => { undone.push(command); return undefined; });
    await press({ type: 'undoRemoval', payload: { id } });
    expect(undone.filter((c) => c === 'undo')).toHaveLength(1);
    expect(errorsOf(panel)).toEqual([]);
  });

  it('removes a column only the design has, with the relationship on it, in one edit', async () => {
    const { report, press, reported, last, panel } = await open();
    expect(differing(report)).toEqual(expect.arrayContaining(['dim_project.parent_project_key extra']));

    await press(remove('col:dim_project:parent_project_key'));

    expect(errorsOf(panel)).toEqual([]);
    expect(applied).toBe(1);
    expect(last('itemsRemoved').message).toBe('Removed parent_project_key and its relationship from your design.');
    expect(columnsOf('dim_project').some((c) => c.name === 'parent_project_key')).toBe(false);
    expect(differing(await reported()).filter((d) => d.includes('parent_project_key'))).toEqual([]);
  });

  it('a difference that has gone since changes nothing and says so', async () => {
    const { press, panel } = await open();
    const design = snapshot(path.join(root, '.erd-studio'));
    await press(take('col:dim_customer:no_such_column'));
    expect(errorsOf(panel)).toEqual([COMPARE_NOTHING_TO_CHANGE_MESSAGE]);
    expect(applied).toBe(0);
    expect(snapshot(path.join(root, '.erd-studio'))).toEqual(design);
  });

  it('a saved change counts as a design edit and as a change from Compare; a refused one is not counted as saved', async () => {
    const { press } = await open();
    const feature = vi.spyOn(telemetry, 'feature');
    const used = vi.spyOn(telemetry, 'diagramUsed');
    const counted = (key: string): number => feature.mock.calls.filter(([k]) => k === key).length;

    await press(take('col:dim_customer:segment'));
    expect([counted('editColumn'), counted('compareApplied')]).toEqual([1, 1]);
    expect(used.mock.calls.filter(([, kind]) => kind === 'edit')).toHaveLength(1);

    await press(take('col:dim_customer:no_such_column'));
    expect([counted('editColumn'), counted('compareApplied')]).toEqual([2, 1]);
  });

  it('is refused on the Physical tab', async () => {
    const { press, panel } = await open();
    await press({ type: 'switchStage', payload: { stage: 'physical', requestId: 1 } });
    await press(take('col:dim_customer:segment'));
    expect(errorsOf(panel)).toEqual([expect.stringContaining('read-only')]);
    expect(applied).toBe(0);
  });

  describe('the request for dbt', () => {
    const KEYS = ['col:fct_task_event:duration_hours', 'col:dim_project:parent_project_key'];
    const ask = (to: string): Posted => ({ type: 'requestDbtChanges', payload: { keys: KEYS, to } });
    let chat: unknown[];

    beforeEach(() => {
      chat = [];
      vi.spyOn(vscode.commands, 'executeCommand').mockImplementation(async (...args: unknown[]) => { chat.push(args); return undefined; });
    });

    it('read shows the text, names the dbt files, and hands nothing over', async () => {
      const { press, last, panel } = await open();
      const files = snapshot(root);
      const copied = vi.spyOn(vscode.env.clipboard, 'writeText');
      await press(ask('read'));
      const answer = last('dbtRequest');
      expect(answer).toMatchObject({ to: 'read', changes: 2 });
      expect(answer.text).toContain('Make only these 2 changes, and leave the design files alone.');
      expect(answer.text).toMatch(/fct_task_event: models\/\S+/);
      expect(answer.text).toMatch(/- Add column duration_hours \(.+\)/);
      expect(copied).not.toHaveBeenCalled();
      expect(errorsOf(panel)).toEqual([]);
      expect(snapshot(root)).toEqual(files);
    });

    it('Copilot Chat opens with the request typed in and not sent', async () => {
      vi.spyOn(vscode.commands, 'getCommands').mockResolvedValue(['workbench.action.chat.open']);
      const { press, last } = await open();
      const files = snapshot(root);
      await press(ask('copilot'));
      expect(chat).toEqual([['workbench.action.chat.open', { query: expect.stringContaining('duration_hours'), isPartialQuery: true, mode: 'agent' }]]);
      expect(last('dbtRequest')).toEqual({ to: 'copilot', changes: 2 });
      expect(snapshot(root)).toEqual(files);
    });

    it('without Copilot Chat it is copied, and the panel is not told Copilot has it', async () => {
      vi.spyOn(vscode.commands, 'getCommands').mockResolvedValue([]);
      const copied = vi.spyOn(vscode.env.clipboard, 'writeText');
      const { press, last } = await open();
      await press(ask('copilot'));
      expect(copied).toHaveBeenCalledWith(expect.stringContaining('duration_hours'));
      expect(last('dbtRequest')).toEqual({ to: 'copy', changes: 2 });
      expect(last('canvasNotice').message).toContain('could not be opened here');
    });

    it('the other assistants get it on the clipboard', async () => {
      const copied = vi.spyOn(vscode.env.clipboard, 'writeText');
      const { press, last } = await open();
      await press(ask('codex'));
      expect(copied).toHaveBeenCalledTimes(1);
      expect(last('canvasNotice').message).toBe('Copied the request. Paste it into Codex to start.');
      expect(last('dbtRequest')).toEqual({ to: 'codex', changes: 2 });
    });
  });
});
