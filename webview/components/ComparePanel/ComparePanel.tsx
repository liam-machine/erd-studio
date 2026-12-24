/**
 * ComparePanel — how the design differs from dbt, and what to do about it,
 * beside the diagram.
 *
 * Three sections (lib/compareRows). What only dbt has is added to the design
 * at once, with Undo; where the two differ, one click says which side is
 * right; what only the design has is ticked and handed to the user's AI
 * assistant as one written request, because ERD Studio never edits dbt's
 * files. Every change to the design is the host's (`applyCompareChanges`):
 * one edit, one undo step, after which it works the comparison out again.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { Panel, useReactFlow } from '@xyflow/react';

import { useEditorStore } from '../../store/editorStore';
import { useSend } from '../../hooks/useMessageBus';
import { AI_ASSISTANTS, type AiAssistantId } from '../../../src/types/aiAssistants';
import {
  NO_CHOICES,
  isTicked,
  keysToAdd,
  rowsByTable,
  rowsForDbt,
  tickRows,
  unreadableTables,
  type CompareChoices,
  type CompareRow,
} from '../../lib/compareRows';
import {
  COMPARE_PANEL_MAX_WIDTH_PX,
  FIT_MAX_ZOOM,
  compareFocusRightInset,
  comparePanelInset,
  fitViewPadding,
  fitsBesideDetail,
  hidesPartOfWholeDiagram,
  measureTopInsetFrom,
} from '../../lib/fitViewPadding';
import { IconBack, IconCheck, IconChevronDown, IconClose, IconMore } from '../Toolbar/toolbarIcons';
import { useCompare, useStartPendingCompare } from '../Toolbar/useCompare';
import { useToolbarMenu } from '../Toolbar/useToolbarMenu';
import './ComparePanel.css';

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

const counted = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** How each assistant takes the request: Copilot's chat and Claude Code open with it, the others get it by copy and paste. */
const HAND_OVER: Record<AiAssistantId, { menu: string; how: string; short: string; opens: boolean }> = {
  copilot: { menu: 'Copilot Chat', how: 'opens the chat', short: 'Copilot', opens: true },
  claude: { menu: 'Claude Code', how: 'opens it', short: 'Claude Code', opens: true },
  codex: { menu: 'Codex', how: 'copy and paste', short: 'Codex', opens: false },
  gemini: { menu: 'Gemini CLI', how: 'copy and paste', short: 'Gemini CLI', opens: false },
  cursor: { menu: 'Cursor', how: 'copy and paste', short: 'Cursor', opens: false },
};

/** Copilot first (it is VS Code's own chat), then the rest in their usual order. */
const ASSISTANT_ORDER: readonly AiAssistantId[] = ['copilot', ...AI_ASSISTANTS.map((a) => a.id).filter((id) => id !== 'copilot')];

function sendHint(to: AiAssistantId, changes: number): string {
  if (changes === 0) return 'Tick what dbt should change.';
  const n = counted(changes, 'change');
  if (to === 'copilot') return `${n}, written out for you. Nothing starts until you press send.`;
  if (to === 'claude') return `${n}. Opens Claude Code in a terminal and asks you first.`;
  return `${n}. Paste it into ${HAND_OVER[to].short} to start.`;
}

/** What the panel says when nothing differs. */
export function matchedText(tables: number, unreadable: number): string {
  const compared = tables - unreadable;
  if (compared <= 0) return tables === 0 ? 'This diagram has no tables yet.' : 'No table on this diagram could be read.';
  if (unreadable > 0) return `The ${counted(compared, 'table')} that could be read ${compared === 1 ? 'has' : 'have'} the same columns, types and relationships in both.`;
  return compared === 1
    ? 'The table on this diagram has the same columns, types and relationships in both.'
    : `All ${compared} tables on this diagram have the same columns, types and relationships in both.`;
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

/** The canvas's width in px (0 until measured), kept current as the editor is resized. */
function useFlowWidth(inside: HTMLElement | null): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const flow = inside?.closest('.react-flow');
    if (!flow) return undefined;
    const measure = (): void => setWidth(flow.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(flow);
    return () => observer.disconnect();
  }, [inside]);
  return width;
}

/** "dbt has not been compiled since your files changed", with the button that does it. */
function StalenessWarning() {
  const send = useSend();
  if (!useEditorStore((s) => s.manifestStale)) return null;
  return (
    <div className="compare-panel__stale">
      <span>dbt&apos;s compiled files may be out of date.</span>
      <button type="button" className="compare-panel__button" onClick={() => send({ type: 'runDbtCompile' })}>Run dbt compile</button>
    </div>
  );
}

function Header({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <header className="compare-panel__header">
      <h2 className="compare-panel__title">{title}</h2>
      <button type="button" className="compare-panel__icon" onClick={onClose} aria-label="Stop comparing" title="Stop comparing"><IconClose size={14} /></button>
    </header>
  );
}

/** An open menu: a row's "…", placed in the panel's own pixels, or the footer's list of assistants. */
type OpenMenu = { kind: 'row'; row: CompareRow; top?: number; bottom?: number } | { kind: 'send' };

// ---------------------------------------------------------------------------
// The open panel
// ---------------------------------------------------------------------------

function OpenPanel() {
  const send = useSend();
  const { fitView, getNodes, getNodesBounds, getViewport } = useReactFlow();
  const rows = useEditorStore((s) => s.compareRows);
  const report = useEditorStore((s) => s.discrepancyReport);
  const domain = useEditorStore((s) => s.domain);
  const request = useEditorStore((s) => s.dbtRequest);
  const setRequest = useEditorStore((s) => s.setDbtRequest);
  const firstAssistant = useEditorStore((s) => s.compareAssistant);
  const errors = useEditorStore((s) => s.recentErrors);
  const selectNode = useEditorStore((s) => s.selectNode);
  const setExpandedNodes = useEditorStore((s) => s.setExpandedNodes);
  const { stop } = useCompare('logical');
  // The Detail Panel shows (top-right) exactly when it is open on a table of
  // this diagram, the same test DetailPanel itself makes. While it shows,
  // this panel moves left of it, on a canvas wide enough for both.
  const detailPanelShown = useEditorStore(
    (s) => s.detailPanelOpen && !!s.selectedNode && !!s.domain?.models.some((m) => m.name === s.selectedNode),
  );

  const [choices, setChoices] = useState<CompareChoices>(NO_CHOICES);
  const [picked, setPicked] = useState<AiAssistantId | null>(null);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  // Rows whose change to the design is on its way: their buttons wait for the host's answer.
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setBusy(new Set()), [report, errors]);

  const [root, setRoot] = useState<HTMLElement | null>(null);
  const menuRef = useToolbarMenu<HTMLElement>(menu !== null, () => setMenu(null));
  const rootRef = useCallback((el: HTMLElement | null) => {
    (menuRef as { current: HTMLElement | null }).current = el;
    setRoot(el);
  }, [menuRef]);
  const flowWidth = useFlowWidth(root);
  const besideDetail = detailPanelShown && fitsBesideDetail(flowWidth);

  // A diagram that was all in sight stays all in sight beside the panel.
  useEffect(() => {
    const covered = root ? comparePanelInset(root) : undefined;
    const size = root?.closest('.react-flow')?.getBoundingClientRect();
    if (covered === undefined || !size || !hidesPartOfWholeDiagram(getNodesBounds(getNodes()), getViewport(), size, covered)) return;
    void fitView({ padding: fitViewPadding(measureTopInsetFrom(root), covered), maxZoom: FIT_MAX_ZOOM, duration: 300 });
  }, [root]); // eslint-disable-line react-hooks/exhaustive-deps -- once, as the panel opens

  const assistant = picked ?? firstAssistant ?? 'copilot';
  const live = useMemo(() => rows.filter((r) => !r.settled), [rows]);
  const forDbt = useMemo(() => rowsForDbt(rows, choices), [rows, choices]);
  const dbtKeys = useMemo(() => [...new Set(forDbt.flatMap((r) => r.keys))], [forDbt]);
  const sent = request && request.to !== 'read' && request.to !== 'copy' ? request : null;

  /** A decision about dbt: what was sent no longer says it. */
  const choose = useCallback((next: Partial<CompareChoices>) => {
    setChoices((c) => ({ ...c, ...next }));
    setRequest(null);
    setMenu(null);
  }, [setRequest]);

  const show = useCallback((table: string) => {
    setMenu(null);
    selectNode(table);
    // Opened, so that the row being talked about is there to see.
    const { expandedNodes, allExpanded } = useEditorStore.getState();
    if (!allExpanded && !expandedNodes.has(table)) setExpandedNodes([...expandedNodes, table], false);
    const flowWidth = root?.closest('.react-flow')?.getBoundingClientRect().width ?? 0;
    const width = root?.getBoundingClientRect().width || COMPARE_PANEL_MAX_WIDTH_PX;
    // A frame later, once the opened table has its height.
    window.requestAnimationFrame(() => {
      void fitView({
        nodes: [{ id: table }],
        duration: 300,
        maxZoom: FIT_MAX_ZOOM,
        padding: fitViewPadding(measureTopInsetFrom(root), compareFocusRightInset(flowWidth, width, detailPanelShown)),
      });
    });
  }, [root, selectNode, setExpandedNodes, fitView, detailPanelShown]);

  const change = useCallback((kind: 'take' | 'remove', changed: readonly CompareRow[]) => {
    const keys = kind === 'take' ? keysToAdd(rows, changed) : changed.flatMap((r) => r.keys);
    setMenu(null);
    setBusy((b) => new Set([...b, ...changed.map((r) => r.key)]));
    send({ type: 'applyCompareChanges', payload: { kind, keys } });
  }, [rows, send]);

  const ask = useCallback((to: 'read' | 'copy' | AiAssistantId) => {
    setMenu(null);
    if (dbtKeys.length > 0) send({ type: 'requestDbtChanges', payload: { keys: dbtKeys, to } });
  }, [dbtKeys, send]);

  const openRowMenu = (row: CompareRow) => (e: MouseEvent<HTMLButtonElement>) => {
    if (menu?.kind === 'row' && menu.row.key === row.key) { setMenu(null); return; }
    const at = e.currentTarget.getBoundingClientRect();
    const panel = root?.getBoundingClientRect() ?? at;
    // Down from the button, or up from it in the lower half of the panel.
    setMenu(at.top - panel.top < panel.height / 2
      ? { kind: 'row', row, top: at.bottom - panel.top + 2 }
      : { kind: 'row', row, bottom: panel.bottom - at.top + 2 });
  };

  // --- Rows ------------------------------------------------------------------

  const more = (row: CompareRow) => (
    <button
      type="button"
      className="compare-panel__icon compare-panel__icon--row"
      aria-label={`More for ${row.name}`}
      aria-haspopup="menu"
      aria-expanded={menu?.kind === 'row' && menu.row.key === row.key}
      onClick={openRowMenu(row)}
    >
      <IconMore />
    </button>
  );
  const note = (text: string, done = true) => (
    <span className={`compare-panel__note${done ? ' compare-panel__note--done' : ''}`}>{text}</span>
  );
  const label = (row: CompareRow) => (
    <>
      <span className="compare-panel__name" title={row.name}>{row.name}</span>
      <span className="compare-panel__detail" title={row.detail}>{row.detail}</span>
    </>
  );

  const fromDbtRow = (row: CompareRow) => {
    let end: ReactNode;
    if (row.settled) end = note(row.settled);
    else if (row.kind === 'table') {
      end = <button type="button" className="compare-panel__button" onClick={() => send({ type: 'addModelsFromDbt' })}>Add…</button>;
    } else if (choices.dropped.has(row.key)) end = <>{note('To remove from dbt', false)}{more(row)}</>;
    else {
      const waits = row.needs.some((need) => need.startsWith('model:'));
      end = (
        <>
          {waits
            ? note('Add its table first', false)
            : (
              <button type="button" className="compare-panel__button" disabled={busy.has(row.key)} aria-label={`Add ${row.name} to your design`} onClick={() => change('take', [row])}>
                Add
              </button>
            )}
          {more(row)}
        </>
      );
    }
    return <div className="compare-panel__row" key={row.key}>{label(row)}{end}</div>;
  };

  const differentRow = (row: CompareRow) => {
    const kept = choices.kept.has(row.key);
    const side = (which: 'design' | 'dbt') => {
      const on = which === 'design' ? kept : row.settled === 'Used';
      return (
        <button
          type="button"
          className={`compare-panel__side${on ? ' compare-panel__side--on' : ''}`}
          aria-pressed={on}
          disabled={row.settled !== undefined || busy.has(row.key)}
          onClick={() => {
            if (which === 'dbt') { choose({ kept: without(choices.kept, row.key) }); change('take', [row]); return; }
            choose({ kept: kept ? without(choices.kept, row.key) : new Set([...choices.kept, row.key]) });
          }}
        >
          <span className="compare-panel__side-who">{which === 'design' ? 'Your design' : 'dbt'}</span>
          <span className="compare-panel__side-what">{row.sides?.[which]}</span>
          <span className="compare-panel__side-act">{which === 'design' ? (kept ? 'Goes to dbt' : row.settled ? '' : 'Keep') : on ? 'Used' : 'Use'}</span>
        </button>
      );
    };
    return (
      <fieldset className="compare-panel__choice" key={row.key}>
        <legend className="compare-panel__name">{row.name}</legend>
        {side('design')}
        {side('dbt')}
      </fieldset>
    );
  };

  const fromDesignRow = (row: CompareRow) => (row.settled
    ? <div className="compare-panel__row" key={row.key}>{label(row)}{note(row.settled)}</div>
    : (
      <div className="compare-panel__row" key={row.key}>
        <label className="compare-panel__tick">
          <input
            type="checkbox"
            checked={isTicked(row, choices.flipped)}
            onChange={(e) => choose({ flipped: tickRows(rows, [row], e.target.checked, choices.flipped) })}
          />
          {label(row)}
        </label>
        {more(row)}
      </div>
    ));

  const section = (title: string, of: CompareRow['section'], draw: (row: CompareRow) => ReactNode, action?: ReactNode) => {
    const held = rows.filter((r) => r.section === of);
    if (held.length === 0) return null;
    const left = held.filter((r) => !r.settled).length;
    return (
      <section className="compare-panel__section" aria-label={title}>
        <div className="compare-panel__section-head">
          <h3>{title}{left > 0 && <span className="compare-panel__count">{left}</span>}</h3>
          {action}
        </div>
        {rowsByTable(held).map(({ table, rows: ofTable }) => (
          <div key={table}>
            <button type="button" className="compare-panel__table" title={`Show ${table} on the diagram`} onClick={() => show(table)}>{table}</button>
            {ofTable.map(draw)}
          </div>
        ))}
      </section>
    );
  };

  // --- Views -----------------------------------------------------------------

  const frame = (view: string, children: ReactNode) => (
    <Panel position="top-right" className={`compare-panel compare-panel--${view}${besideDetail ? ' compare-panel--beside-detail' : ''}`}>
      <section
        className="compare-panel__frame"
        aria-label="Compare with dbt"
        ref={rootRef}
        onMouseDown={(e) => {
          if (menu && !(e.target as HTMLElement).closest('.compare-panel__menu, [aria-expanded="true"]')) setMenu(null);
        }}
      >
        {children}
      </section>
    </Panel>
  );

  const unread = unreadableTables(domain);
  if (live.length === 0) {
    return frame('matched', (
      <>
        <Header title={unread.length > 0 ? 'No differences found' : 'Your design and dbt match'} onClose={stop} />
        <StalenessWarning />
        <div className="compare-panel__matched">
          <p>{matchedText(domain?.models.length ?? 0, unread.length)}</p>
          <button type="button" className="compare-panel__button" onClick={stop}>Stop comparing</button>
        </div>
      </>
    ));
  }

  if (request?.to === 'read') {
    return frame('request', (
      <>
        <header className="compare-panel__header">
          <button type="button" className="compare-panel__icon" onClick={() => setRequest(null)} aria-label="Back to the differences" title="Back to the differences"><IconBack /></button>
          <h2 className="compare-panel__title">The request</h2>
          <button type="button" className="compare-panel__button" onClick={() => ask('copy')}>Copy</button>
        </header>
        <pre className="compare-panel__request" tabIndex={0}>{request.text}</pre>
      </>
    ));
  }

  const addable = rows.filter((r) => r.section === 'fromDbt' && !r.settled && r.kind !== 'table'
    && !choices.dropped.has(r.key) && !r.needs.some((need) => need.startsWith('model:')));
  const tickable = rows.filter((r) => r.section === 'fromDesign' && !r.settled);
  const allTicked = tickable.every((r) => isTicked(r, choices.flipped));
  const { short, opens } = HAND_OVER[assistant];

  return frame('list', (
    <>
      <Header title={`${counted(live.length, 'difference')} from dbt`} onClose={stop} />
      <StalenessWarning />
      <div className="compare-panel__scroll" onScroll={() => { if (menu?.kind === 'row') setMenu(null); }}>
        {unread.length > 0 && (
          <p className="compare-panel__unread">Left out, because {unread.length === 1 ? 'its file does' : 'their files do'} not read: {unread.join(', ')}.</p>
        )}
        {section('Missing from your design', 'fromDbt', fromDbtRow, addable.length > 0 && (
          <button type="button" className="compare-panel__button compare-panel__button--primary" disabled={busy.size > 0} onClick={() => change('take', addable)}>
            {addable.length === 1 ? 'Add it' : `Add all ${addable.length}`}
          </button>
        ))}
        {section(rows.some((r) => r.section === 'different' && r.kind === 'relationship') ? 'Different' : 'Different type', 'different', differentRow)}
        {section('Missing from dbt', 'fromDesign', fromDesignRow, tickable.length > 0 && (
          <button type="button" className="compare-panel__button" onClick={() => choose({ flipped: tickRows(rows, tickable, !allTicked, choices.flipped) })}>
            {allTicked ? 'Untick all' : 'Tick all'}
          </button>
        ))}
      </div>

      <footer className="compare-panel__footer">
        {sent ? (
          <div className="compare-panel__sent" role="status">
            <div>
              <strong>{counted(sent.changes, 'change')} {HAND_OVER[sent.to as AiAssistantId].opens ? 'in' : 'copied for'} {HAND_OVER[sent.to as AiAssistantId].menu}</strong>
              <p>Rows clear here as your dbt files change.</p>
            </div>
            <button type="button" className="compare-panel__button" onClick={() => { setRequest(null); send({ type: 'refreshManifest' }); }}>Check now</button>
          </div>
        ) : (
          <>
            <div className="compare-panel__split">
              <button type="button" className="compare-panel__send" disabled={forDbt.length === 0} onClick={() => ask(assistant)}>
                {opens ? `Ask ${short} to update dbt` : `Copy request for ${short}`}
              </button>
              <button
                type="button"
                className="compare-panel__send compare-panel__send--menu"
                aria-label="Choose another assistant"
                title="Choose another assistant"
                aria-haspopup="menu"
                aria-expanded={menu?.kind === 'send'}
                onClick={() => setMenu(menu?.kind === 'send' ? null : { kind: 'send' })}
              >
                <IconChevronDown size={14} />
              </button>
            </div>
            <p className="compare-panel__hint">{sendHint(assistant, forDbt.length)}</p>
          </>
        )}
        {menu?.kind === 'send' && (
          <div className="compare-panel__menu compare-panel__menu--send" role="menu" aria-label="Send the changes to">
            <div className="compare-panel__menu-head">Send the changes to</div>
            {ASSISTANT_ORDER.map((id) => (
              <button key={id} type="button" role="menuitemradio" aria-checked={id === assistant} className="compare-panel__menu-item" onClick={() => { setPicked(id); setMenu(null); }}>
                <span className="compare-panel__menu-check">{id === assistant && <IconCheck size={14} />}</span>
                <span>{HAND_OVER[id].menu}</span>
                <span className="compare-panel__menu-how">{HAND_OVER[id].how}</span>
              </button>
            ))}
            <div className="compare-panel__menu-line" />
            <button type="button" role="menuitem" className="compare-panel__menu-item" disabled={forDbt.length === 0} onClick={() => ask('read')}>Read the request first</button>
            <button type="button" role="menuitem" className="compare-panel__menu-item" disabled={forDbt.length === 0} onClick={() => ask('copy')}>Copy the request</button>
          </div>
        )}
      </footer>

      {menu?.kind === 'row' && (
        <div className="compare-panel__menu compare-panel__menu--row" role="menu" aria-label={menu.row.name} style={{ top: menu.top, bottom: menu.bottom }}>
          {menu.row.section === 'fromDbt' && (menu.row.kind === 'column' || menu.row.kind === 'relationship') && (
            choices.dropped.has(menu.row.key)
              ? <button type="button" role="menuitem" className="compare-panel__menu-item" onClick={() => choose({ dropped: without(choices.dropped, menu.row.key) })}>Keep it in dbt</button>
              : <button type="button" role="menuitem" className="compare-panel__menu-item" onClick={() => choose({ dropped: new Set([...choices.dropped, menu.row.key]) })}>Remove from dbt instead</button>
          )}
          {menu.row.removable && (
            <button
              type="button"
              role="menuitem"
              className="compare-panel__menu-item"
              onClick={() => {
                if (menu.row.removable === 'difference') { change('remove', [menu.row]); return; }
                setMenu(null);
                send({ type: 'removeModel', payload: { modelName: menu.row.table } });
              }}
            >
              {menu.row.removable === 'table' ? 'Remove from this diagram' : 'Remove from your design'}
            </button>
          )}
          <button type="button" role="menuitem" className="compare-panel__menu-item" onClick={() => show(menu.row.table)}>Show on the diagram</button>
        </div>
      )}
    </>
  ));
}

function without(keys: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(keys);
  next.delete(key);
  return next;
}

/** The panel, while a comparison is on. Its choices start afresh each time. */
export function ComparePanel() {
  useStartPendingCompare();
  const open = useEditorStore((s) => s.discrepancyVisible && s.discrepancyReport !== null);
  return open ? <OpenPanel /> : null;
}
