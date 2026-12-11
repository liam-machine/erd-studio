// @vitest-environment jsdom
/**
 * The column type drop-down (#421): it lists the project's own data types
 * (fields.yml's `data_types:`) instead of the built-in ones when the project
 * has any, a named type sends its physical type, and a box takes any type.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { DisplaySubjectArea } from '@erd-studio/core';

import { DATA_TYPES, DataTypeSelect } from '../../src/components/common/DataTypeSelect';
import { ColumnRowEditor } from '../../src/components/common/ColumnRowEditor';
import { CanvasStoreProvider, createCanvasStore } from '../../src/store/editorStore';

afterEach(cleanup);

const PROJECT_TYPES = [
  { name: 'short_string', type: 'varchar(10)' },
  { name: 'long_string', type: 'varchar(255)' },
  { name: 'date', type: 'date' },
];

function domainWith(dataTypes?: typeof PROJECT_TYPES): DisplaySubjectArea {
  return {
    name: 'sales',
    models: [],
    relationships: [],
    ...(dataTypes ? { fields: { tables: [], columns: [], leftOut: [], dataTypes } } : {}),
  } as unknown as DisplaySubjectArea;
}

const optionNames = (): Array<string | null | undefined> =>
  screen.getAllByRole('option').map((o) => o.querySelector('.data-type-select__option-name')?.textContent);

describe('DataTypeSelect', () => {
  it('without a project list, offers the built-in types (also with no store, or an older core)', () => {
    render(<DataTypeSelect value="INT" onChange={() => {}} autoOpen />);
    expect(optionNames()).toEqual([...DATA_TYPES]);
    cleanup();
    render(
      <CanvasStoreProvider store={createCanvasStore({ domain: domainWith() })}>
        <DataTypeSelect value="INT" onChange={() => {}} autoOpen />
      </CanvasStoreProvider>,
    );
    expect(optionNames()).toEqual([...DATA_TYPES]);
  });

  it("lists the project's types instead of the built-in ones, and a name sends its physical type", () => {
    const onChange = vi.fn();
    render(
      <CanvasStoreProvider store={createCanvasStore({ domain: domainWith(PROJECT_TYPES) })}>
        <DataTypeSelect value="varchar(255)" onChange={onChange} autoOpen />
      </CanvasStoreProvider>,
    );
    expect(optionNames()).toEqual(['short_string', 'long_string', 'date']);
    const options = screen.getAllByRole('option');
    // The physical type is shown beside a name that differs from it, and the column's own type is the selected row.
    expect(options[0].querySelector('.data-type-select__option-type')?.textContent).toBe('varchar(10)');
    expect(options[2].querySelector('.data-type-select__option-type')).toBeNull();
    expect(options.map((o) => o.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    fireEvent.click(options[0]);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('varchar(10)');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('opens on a box holding the current type, which takes any type and sends it on Enter', () => {
    const onChange = vi.fn();
    render(<DataTypeSelect value="varchar(10)" onChange={onChange} autoOpen options={PROJECT_TYPES} />);
    const box = screen.getByRole('textbox') as HTMLInputElement;
    expect(box.value).toBe('varchar(10)');
    expect(document.activeElement).toBe(box);
    // A space is typed, never taken as "pick the focused option".
    expect(fireEvent.keyDown(box, { key: ' ' })).toBe(true);
    fireEvent.change(box, { target: { value: '  double precision ' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('double precision');
  });

  it('a listed name typed out sends its type, as picking it does', () => {
    const onChange = vi.fn();
    render(<DataTypeSelect value="INT" onChange={onChange} autoOpen options={PROJECT_TYPES} />);
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'short_string' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('varchar(10)');
  });

  it('two names for one type: only the first is the selected row', () => {
    render(<DataTypeSelect value="int" onChange={() => {}} autoOpen options={[{ name: 'id', type: 'int' }, { name: 'count', type: 'int' }]} />);
    expect(screen.getAllByRole('option').map((o) => o.getAttribute('aria-selected'))).toEqual(['true', 'false']);
  });

  it('a key pressed in the drop-down goes no further: not to the table behind it, nor the canvas', () => {
    const parentKeyDown = vi.fn();
    const windowKeyDown = vi.fn();
    window.addEventListener('keydown', windowKeyDown);
    render(
      <div onKeyDown={parentKeyDown}>
        <DataTypeSelect value="INT" onChange={() => {}} autoOpen options={PROJECT_TYPES} />
      </div>,
    );
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getAllByRole('option')[0], { key: 'ArrowDown' });
    fireEvent.keyDown(screen.getAllByRole('option')[1], { key: 'Escape' });
    window.removeEventListener('keydown', windowKeyDown);
    expect(parentKeyDown).not.toHaveBeenCalled();
    expect(windowKeyDown).not.toHaveBeenCalled();
  });

  it.each(['', '   '])('Enter on an empty box (%j) sends nothing and closes', (text) => {
    const onChange = vi.fn();
    const onBlur = vi.fn();
    render(<DataTypeSelect value="" onChange={onChange} onBlur={onBlur} autoOpen />);
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: text } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
    expect(onBlur).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('Escape in the box closes without sending, and Enter while composing (IME) is left alone', () => {
    const onChange = vi.fn();
    const onBlur = vi.fn();
    render(<DataTypeSelect value="INT" onChange={onChange} onBlur={onBlur} autoOpen />);
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'decimal' } });
    fireEvent.keyDown(box, { key: 'Enter', isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).not.toBeNull();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onChange).not.toHaveBeenCalled();
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  it('the arrow keys move from the box into the list, where Enter picks', () => {
    const onChange = vi.fn();
    render(<DataTypeSelect value="INT" onChange={onChange} autoOpen options={PROJECT_TYPES} />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowDown' });
    const options = screen.getAllByRole('option');
    expect(document.activeElement).toBe(options[0]);
    fireEvent.keyDown(options[0], { key: 'ArrowDown' });
    expect(document.activeElement).toBe(options[1]);
    fireEvent.keyDown(options[1], { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith('varchar(255)');
  });

  it('a click in the box is inside the drop-down: it stays open', async () => {
    const onBlur = vi.fn();
    render(<DataTypeSelect value="INT" onChange={() => {}} onBlur={onBlur} autoOpen />);
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    fireEvent.mouseDown(screen.getByRole('textbox'));
    expect(onBlur).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox')).not.toBeNull();
    fireEvent.mouseDown(document.body);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });
});

describe('DataTypeSelect inside a column row', () => {
  it('moving focus between the box and the list neither saves nor closes; the pick is saved once', async () => {
    const onUpdate = vi.fn();
    render(
      <CanvasStoreProvider store={createCanvasStore({ domain: domainWith(PROJECT_TYPES) })}>
        <ColumnRowEditor
          column={{ name: 'country_code', dataType: 'STRING', description: '' } as never}
          mode="editable"
          existingColumnNames={['country_code']}
          onUpdate={onUpdate}
        />
      </CanvasStoreProvider>,
    );
    fireEvent.doubleClick(document.querySelector('.column-row-editor__type')!);
    const frame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));
    await frame();
    const box = screen.getByRole('textbox');
    for (let i = 0; i < 3; i++) {
      screen.getAllByRole('option')[i].focus();
      await frame();
      box.focus();
      await frame();
    }
    expect(onUpdate).not.toHaveBeenCalled();
    expect(screen.queryByRole('listbox')).not.toBeNull();
    fireEvent.click(screen.getAllByRole('option')[0]);
    await frame();
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate.mock.calls[0][0]).toMatchObject({ name: 'country_code', dataType: 'varchar(10)' });
  });
});
