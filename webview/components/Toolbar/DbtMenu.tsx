/**
 * DbtMenu — the toolbar's **dbt** button and its menu: everything that is
 * about the dbt project rather than the design. Compare this stage with the
 * other, read dbt's files again, and copy a `dbt build`, `run` or `test`
 * command (GitHub #378) for the tables selected on the canvas (none: the
 * whole diagram). Copying posts `copyDbtCommand`; the host puts the command
 * on the clipboard and says what it copied in a `canvasNotice`. It runs
 * nothing and writes no file, so the menu is on both the Logical and the
 * Physical tab, read-only diagrams included.
 *
 * Shown only in a dbt project: the Toolbar renders it behind `logicalOnly`.
 */

import { useCallback, useMemo, useState } from 'react';
import type { TableFlowNode, AnnotationFlowNode } from '@erd-studio/renderer/editor';

import { useSend } from '../../hooks/useMessageBus';
import { DBT_COMMAND_VERBS, type DbtCommandVerb } from '../../../src/types/dbtCommand';
import type { Stage } from '../../../src/types/semantic';
import { selectedTableNames } from '../../lib/canvasSelection';
import { IconChevronDown, IconCompare, IconRefresh, IconTerminal } from './toolbarIcons';
import { useCompare } from './useCompare';
import { useToolbarMenu } from './useToolbarMenu';

/** How long the button shows that dbt's files are being read (the host shows its own progress). */
const REFRESH_SPIN_MS = 1000;

/** The heading over the three commands: which tables a pick copies one for. */
export function dbtCommandScopeLabel(selected: number, total: number): string {
  const tables = selected > 0
    ? selected === 1 ? 'the selected table' : `the ${selected} selected tables`
    : total === 1 ? 'the table here' : `the ${total} tables here`;
  return `Copy a command for ${tables}`;
}

interface DbtMenuProps {
  stage: Stage;
  nodes: ReadonlyArray<TableFlowNode | AnnotationFlowNode>;
}

export function DbtMenu({ stage, nodes }: DbtMenuProps) {
  const send = useSend();
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const rootRef = useToolbarMenu(open, () => setOpen(false));
  const { comparing, start, stop, wording } = useCompare(stage);

  const selected = useMemo(() => (open ? selectedTableNames(nodes).length : 0), [open, nodes]);
  const total = useMemo(() => (open ? nodes.filter((n) => n.type === 'model').length : 0), [open, nodes]);

  const refresh = useCallback(() => {
    setOpen(false);
    setRefreshing(true);
    send({ type: 'refreshManifest' });
    setTimeout(() => setRefreshing(false), REFRESH_SPIN_MS);
  }, [send]);

  const copy = useCallback(
    (verb: DbtCommandVerb) => {
      const tables = selectedTableNames(nodes);
      send({ type: 'copyDbtCommand', payload: tables.length > 0 ? { verb, tables } : { verb } });
      setOpen(false);
    },
    [nodes, send],
  );

  return (
    <div className="toolbar__dropdown" ref={rootRef}>
      <button
        type="button"
        className="toolbar__dropdown-trigger"
        onClick={() => setOpen((o) => !o)}
        title="Compare with dbt, refresh dbt data, or copy a dbt command"
        aria-label="dbt"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {refreshing ? <span className="toolbar__spinner" /> : <IconTerminal />}
        <span className="toolbar__label">dbt</span>
        <span className="toolbar__dropdown-arrow"><IconChevronDown size={11} /></span>
      </button>
      {open && (
        <div className="toolbar__dropdown-menu" role="menu" aria-label="dbt">
          <button
            type="button"
            className="toolbar__dropdown-item"
            role="menuitem"
            title={comparing ? wording.comparing : wording.title}
            onClick={() => { setOpen(false); if (comparing) stop(); else start(); }}
          >
            <span className="toolbar__glyph" aria-hidden="true"><IconCompare /></span>
            {comparing ? 'Stop comparing' : wording.start}
          </button>
          <button
            type="button"
            className="toolbar__dropdown-item"
            role="menuitem"
            title="Read the dbt project's files again"
            disabled={refreshing}
            onClick={refresh}
          >
            <span className="toolbar__glyph" aria-hidden="true"><IconRefresh /></span>
            Refresh dbt data
          </button>
          <div className="toolbar__dropdown-divider" />
          <div className="toolbar__dropdown-heading">{dbtCommandScopeLabel(selected, total)}</div>
          {DBT_COMMAND_VERBS.map((verb) => (
            <button
              key={verb}
              type="button"
              className="toolbar__dropdown-item"
              role="menuitem"
              title="Copies the command for you to paste in a terminal. Runs nothing."
              disabled={total === 0}
              onClick={() => copy(verb)}
            >
              Copy dbt {verb}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** Beside the stage tabs while a comparison is on, so it is never on unseen; a click stops it. */
export function ComparingPill({ stage }: { stage: Stage }) {
  const { comparing, stop, wording } = useCompare(stage);
  if (!comparing) return null;
  return (
    <button type="button" className="toolbar__comparing" onClick={stop} title="Stop comparing" aria-label={`${wording.comparing}. Stop comparing`}>
      {wording.comparing}
      <span aria-hidden="true">✕</span>
    </button>
  );
}
