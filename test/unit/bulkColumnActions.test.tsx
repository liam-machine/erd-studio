// @vitest-environment jsdom
/**
 * Bulk column actions post one message each, whatever the number of columns
 * ticked, so each is one edit and one undo step.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const send = vi.hoisted(() => vi.fn());
vi.mock('../../packages/renderer/src/host/canvasEnvironment', () => ({ useSend: () => send }));
vi.mock('../../packages/renderer/src/components/common/DataTypeSelect', () => ({
  DataTypeSelect: ({ onChange }: { onChange: (v: string) => void }) => <button onClick={() => onChange('DATE')}>pick DATE</button>,
}));

import { BulkColumnActions } from '../../packages/renderer/src/components/DetailPanel/BulkColumnActions';

const column = (name: string) => ({ name, dataType: 'INT', description: '', isPrimaryKey: false, isForeignKey: false, isNaturalKey: false });

const show = () => render(
  <BulkColumnActions modelName="dim_date" selectedColumns={['a', 'b']} columns={[column('a'), column('b'), column('c')] as never} onClearSelection={() => {}} />,
);

afterEach(() => { cleanup(); send.mockClear(); });

describe('BulkColumnActions', () => {
  it('deletes every ticked column in one message', () => {
    show();
    fireEvent.click(screen.getByText('Delete (2)'));
    expect(send.mock.calls).toEqual([[{ type: 'removeColumns', payload: { modelName: 'dim_date', columnNames: ['a', 'b'] } }]]);
  });

  it('sets a key, and a type, in one message each', () => {
    show();
    fireEvent.click(screen.getByText('NK'));
    fireEvent.click(screen.getByText('Set Type'));
    fireEvent.click(screen.getByText('pick DATE'));
    expect(send.mock.calls.map((c) => c[0])).toEqual([
      { type: 'updateColumns', payload: { modelName: 'dim_date', columnNames: ['a', 'b'], key: { keyType: 'NK', value: true } } },
      { type: 'updateColumns', payload: { modelName: 'dim_date', columnNames: ['a', 'b'], dataType: 'DATE' } },
    ]);
  });
});
