// @vitest-environment jsdom
/**
 * ColumnChoice — the View menu's Columns (#359, #408): All, Keys, Names only
 * or Custom, one of them always on. Custom is a checklist of the three key
 * kinds and a name pattern: a column is shown when it matches any rule that
 * is ticked, a pattern of `*` is every column, and nothing ticked is table
 * names only. It drives the table detail level and the column filter, and
 * posts nothing to the host.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const mockVsCode = vi.hoisted(() => ({ postMessage: vi.fn(), getState: vi.fn(), setState: vi.fn() }));
vi.mock('../../webview/hooks/useVsCodeApi', () => ({
  useVsCodeApi: () => mockVsCode,
}));

import {
  ColumnChoice, COLUMN_PATTERN_DEBOUNCE_MS, describeColumns, matchesEveryName,
} from '../../webview/components/Toolbar/ColumnChoice';
import { useEditorStore } from '../../webview/store/editorStore';

const initialStoreState = useEditorStore.getState();

const col = (name: string, key: '' | 'pk' | 'fk' | 'nk' = '') => ({
  name, dataType: 'string', isPrimaryKey: key === 'pk', isForeignKey: key === 'fk', isNaturalKey: key === 'nk',
});
const table = (id: string, columns: ReturnType<typeof col>[]) => ({
  id, type: 'model', position: { x: 0, y: 0 },
  data: { modelName: id, stage: 'logical', layer: 'gold', columns, isStub: false },
});
const nodes = [
  table('fct_order', [col('order_id', 'pk'), col('customer_id', 'fk'), col('order_date'), col('amount')]),
  table('dim_customer', [col('customer_id', 'pk'), col('customer_code', 'nk'), col('created_date')]),
  table('dim_note', [col('note')]),
];

beforeEach(() => {
  vi.clearAllMocks();
  useEditorStore.setState(initialStoreState, true);
  useEditorStore.setState({ nodes: nodes as never });
  useEditorStore.getState().setTableDetail('keys');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const option = (name: string) => screen.getByRole('radio', { name });
const chosen = () => screen.getAllByRole('radio').filter((r) => r.getAttribute('aria-checked') === 'true').map((r) => r.textContent);
const choose = (name: string) => fireEvent.click(option(name));
const box = (name: string) => screen.getByRole('checkbox', { name: new RegExp(name) }) as HTMLInputElement;
const pattern = () => screen.getByRole('textbox', { name: 'Name matches' }) as HTMLInputElement;
const state = () => useEditorStore.getState();
const filter = () => state().columnFilter ?? null;
const level = () => state().tableDetail ?? null;
const ticks = () => [box('Primary keys').checked, box('Foreign keys').checked, box('Natural').checked];
const summary = () => screen.getByRole('status').textContent;

describe('ColumnChoice: one of four', () => {
  it('shows the choice in force, and follows it', () => {
    render(<ColumnChoice />);
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['All', 'Keys', 'Names only', 'Custom']);
    expect(chosen()).toEqual(['Keys']);
    act(() => { state().setTableDetail('all'); });
    expect(chosen()).toEqual(['All']);
    act(() => { state().setTableDetail('name'); });
    expect(chosen()).toEqual(['Names only']);
    act(() => { state().setTableDetail('keys'); state().setColumnFilter({ primaryKeys: false }); });
    expect(chosen()).toEqual(['Custom']);
  });

  it('before the diagram has loaded none is on', () => {
    act(() => { state().setTableDetail(null); });
    render(<ColumnChoice />);
    expect(chosen()).toEqual([]);
  });

  it('each choice says how many columns it shows; the rules show only under Custom', () => {
    render(<ColumnChoice />);
    expect(summary()).toBe('4 columns in 2 of 3 tables');
    expect(screen.queryByRole('checkbox')).toBeNull();
    choose('All');
    expect(level()).toBe('all');
    expect(summary()).toBe('8 columns in 3 tables');
    choose('Names only');
    expect(level()).toBe('name');
    expect(summary()).toBe('0 columns in 0 of 3 tables');
    choose('Keys');
    expect(level()).toBe('keys');
    expect(filter()).toBeNull();
    expect(mockVsCode.postMessage).not.toHaveBeenCalled();
  });

  it('the arrow keys move the choice, and stay out of the canvas', () => {
    const onKeyDown = vi.fn();
    render(<div onKeyDown={onKeyDown}><ColumnChoice /></div>);
    option('Keys').focus();
    fireEvent.keyDown(option('Keys'), { key: 'ArrowLeft' });
    expect(chosen()).toEqual(['All']);
    expect(document.activeElement).toBe(option('All'));
    fireEvent.keyDown(option('All'), { key: 'ArrowLeft' });
    expect(chosen()).toEqual(['Custom']);
    expect(onKeyDown).not.toHaveBeenCalled();
  });
});

describe('ColumnChoice: Custom', () => {
  it('starts on the three key kinds, and changes nothing until a rule does', () => {
    render(<ColumnChoice />);
    choose('Custom');
    expect(chosen()).toEqual(['Custom']);
    expect(ticks()).toEqual([true, true, true]);
    expect(pattern().value).toBe('');
    expect(summary()).toBe('4 columns in 2 of 3 tables');

    fireEvent.click(box('Primary keys'));
    expect(filter()).toEqual({ primaryKeys: false, foreignKeys: true, naturalKeys: true, namePattern: '' });
    expect(summary()).toBe('2 columns in 2 of 3 tables');
  });

  it('stays on Custom where the rules come to the same as another choice', () => {
    render(<ColumnChoice />);
    choose('Custom');
    for (const name of ['Primary keys', 'Foreign keys', 'Natural']) fireEvent.click(box(name));
    expect(level()).toBe('name');
    expect(ticks()).toEqual([false, false, false]);
    expect(chosen()).toEqual(['Custom']);

    fireEvent.click(box('Foreign keys'));
    expect(level()).toBe('keys');
    expect(filter()).toEqual({ primaryKeys: false, foreignKeys: true, naturalKeys: false, namePattern: '' });
    expect(summary()).toBe('1 column in 1 of 3 tables');

    fireEvent.change(pattern(), { target: { value: '*' } });
    fireEvent.keyDown(pattern(), { key: 'Enter' });
    expect(level()).toBe('all');
    expect(chosen()).toEqual(['Custom']);
    // The filter keeps the key ticks only, so it never carries the * to `keys`.
    expect(filter()?.namePattern).toBe('');
    expect(ticks()).toEqual([false, true, false]);
  });

  it('there is no "All columns" tick beside the rules (#408)', () => {
    render(<ColumnChoice />);
    choose('Custom');
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.queryByRole('checkbox', { name: /All columns/ })).toBeNull();
  });

  it('All and Names only keep the rules for a return to Custom; Keys clears them', () => {
    act(() => { state().setColumnFilter({ primaryKeys: false, naturalKeys: false, namePattern: 'date' }); });
    render(<ColumnChoice />);
    for (const other of ['All', 'Names only']) {
      choose(other);
      choose('Custom');
      expect(level()).toBe('keys');
      expect(ticks()).toEqual([false, true, false]);
      expect(pattern().value).toBe('date');
    }
    choose('Keys');
    choose('Custom');
    expect(ticks()).toEqual([true, true, true]);
    expect(pattern().value).toBe('');
  });

  it('the pattern is applied a moment after typing stops', () => {
    vi.useFakeTimers();
    render(<ColumnChoice />);
    choose('Custom');
    fireEvent.change(pattern(), { target: { value: '*_da' } });
    fireEvent.change(pattern(), { target: { value: '*_date' } });
    expect(filter()).toBeNull();
    act(() => { vi.advanceTimersByTime(COLUMN_PATTERN_DEBOUNCE_MS); });
    expect(filter()?.namePattern).toBe('*_date');
    expect(summary()).toBe('6 columns in 2 of 3 tables');
  });

  it('Enter applies the pattern at once, and so does closing the menu', () => {
    vi.useFakeTimers();
    const { unmount } = render(<ColumnChoice />);
    choose('Custom');
    fireEvent.change(pattern(), { target: { value: 'amount' } });
    fireEvent.keyDown(pattern(), { key: 'Enter' });
    expect(filter()?.namePattern).toBe('amount');
    fireEvent.change(pattern(), { target: { value: 'note' } });
    unmount();
    expect(filter()?.namePattern).toBe('note');
  });

  it('text no regex would accept is just text', () => {
    render(<ColumnChoice />);
    choose('Custom');
    for (const value of ['(', '*xyz*', '(a+)+$', '[']) {
      fireEvent.change(pattern(), { target: { value } });
      expect(() => fireEvent.keyDown(pattern(), { key: 'Enter' })).not.toThrow();
      expect(filter()?.namePattern).toBe(value);
    }
  });

  it('opens on the filter the diagram already has', () => {
    act(() => { state().setColumnFilter({ primaryKeys: false, namePattern: 'date, *_at' }); });
    render(<ColumnChoice />);
    expect(ticks()).toEqual([false, true, true]);
    expect(pattern().value).toBe('date, *_at');
  });

  it('keys typed in the pattern box stay in the box', () => {
    const onKeyDown = vi.fn();
    render(<div onKeyDown={onKeyDown}><ColumnChoice /></div>);
    choose('Custom');
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Delete', 'a']) {
      fireEvent.keyDown(pattern(), { key });
    }
    expect(onKeyDown).not.toHaveBeenCalled();
  });
});

describe('ColumnChoice: what a change leaves alone', () => {
  it('a rule change at the same level keeps a table opened on its own open', () => {
    state().toggleExpansion('fct_order');
    render(<ColumnChoice />);
    choose('Custom');
    fireEvent.click(box('Primary keys'));
    expect([...state().expandedNodes]).toEqual(['fct_order']);
  });

  it('a change of level closes the tables opened on their own', () => {
    state().toggleExpansion('fct_order');
    render(<ColumnChoice />);
    choose('All');
    expect(state().expandedNodes.size).toBe(0);
  });

  it('says nothing about dbt, which a project may not have', () => {
    render(<ColumnChoice />);
    choose('Custom');
    expect(document.body.innerHTML.toLowerCase()).not.toContain('dbt');
  });
});

describe('matchesEveryName', () => {
  it('is true for a term of only *, among any others', () => {
    for (const p of ['*', ' ** ', 'date, *', '*,']) expect(matchesEveryName(p)).toBe(true);
    for (const p of ['', 'date', '*_at', 'dbt_*', '?*', ',']) expect(matchesEveryName(p)).toBe(false);
  });
});

describe('describeColumns', () => {
  it('names each state in a few words', () => {
    expect(describeColumns(null, null)).toBe('');
    expect(describeColumns('all', { primaryKeys: false })).toBe('All');
    expect(describeColumns('name', null)).toBe('Names only');
    expect(describeColumns('keys', null)).toBe('Keys');
    expect(describeColumns('keys', { primaryKeys: false, foreignKeys: true, naturalKeys: true, namePattern: '' })).toBe('FK, NK');
    expect(describeColumns('keys', { primaryKeys: false, foreignKeys: false, naturalKeys: false, namePattern: ' Date ' })).toBe('date');
    expect(describeColumns('keys', { primaryKeys: false, foreignKeys: false, naturalKeys: false, namePattern: '' })).toBe('Names only');
  });
});
