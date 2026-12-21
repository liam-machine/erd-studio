/**
 * ColumnChoice — the View menu's Columns: which columns every table shows.
 *
 *   - All: every column
 *   - Keys: primary, foreign and natural (business) keys
 *   - Names only: no columns
 *   - Custom: any of the three key kinds, plus the columns whose name matches
 *     a pattern; a column is shown when it matches any rule that is ticked
 *
 * One of the four is on, always. Earlier versions had an "All columns" tick
 * beside the rules, which said the same as a pattern of `*` by a second
 * route (#408); here All is a choice of its own, and `*` in the box still
 * shows every column. With no rule on, Custom shows names only.
 *
 * It drives the diagram's table detail level (`all`, `keys`, `name`) and, at
 * `keys`, the column filter. A view preference: shown on every stage and on
 * read-only diagrams, kept per diagram in the webview's own state
 * (useStatePersistence) and never posted to the host or written to a file.
 *
 * A change of level puts every table at it, closing the tables opened on
 * their own; a change of rule at the same level leaves them open.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  COLUMN_NAME_PATTERN_MAX,
  columnNameTerms,
  normaliseColumnFilter,
  resolveVisibleColumns,
  type ColumnFilter,
  type TableDetail,
} from '@erd-studio/renderer/editor';

import { useEditorStore } from '../../store/editorStore';
import { Segmented, type SegmentedOption } from './Segmented';

/** How long the pattern box waits after the last keystroke before the diagram redraws. */
export const COLUMN_PATTERN_DEBOUNCE_MS = 150;

type KeyRule = 'primaryKeys' | 'foreignKeys' | 'naturalKeys';
type Rules = Required<ColumnFilter>;

/** The three key rules, in menu order, with their labels. */
export const COLUMN_FILTER_RULES: ReadonlyArray<{ key: KeyRule; label: string; badge: string }> = [
  { key: 'primaryKeys', label: 'Primary keys', badge: 'PK' },
  { key: 'foreignKeys', label: 'Foreign keys', badge: 'FK' },
  { key: 'naturalKeys', label: 'Natural (business) keys', badge: 'NK' },
];

type Choice = TableDetail | 'custom';

const CHOICES: ReadonlyArray<SegmentedOption<Choice>> = [
  { value: 'all', label: 'All', title: 'Every column' },
  { value: 'keys', label: 'Keys', title: 'Primary, foreign and natural keys' },
  { value: 'name', label: 'Names only', title: 'Table names, no columns' },
  { value: 'custom', label: 'Custom', title: 'Choose the kinds of key, or columns by name' },
];

const NO_RULES: Rules = { primaryKeys: false, foreignKeys: false, naturalKeys: false, namePattern: '' };

/** What the name box holds at the `all` level. */
export const ALL_COLUMNS_PATTERN = '*';

/** Whether `pattern` has a term of only `*`, which matches every column name. */
export function matchesEveryName(pattern: string): boolean {
  return columnNameTerms(pattern).some((term) => /^\*+$/.test(term));
}

/**
 * The rules the checklist shows as ticked. At `name` nothing is; otherwise
 * the filter, where null is the three key kinds and no pattern. At `all` the
 * key ticks are the filter's, kept for when the pattern is cleared, and the
 * pattern is `*`.
 */
function rulesOf(level: TableDetail | null, filter: ColumnFilter | null): Rules {
  if (level === 'name') return NO_RULES;
  return {
    primaryKeys: filter?.primaryKeys !== false,
    foreignKeys: filter?.foreignKeys !== false,
    naturalKeys: filter?.naturalKeys !== false,
    namePattern: level === 'all' ? ALL_COLUMNS_PATTERN : filter?.namePattern ?? '',
  };
}

function hasNoRule(rules: Rules): boolean {
  return !rules.primaryKeys && !rules.foreignKeys && !rules.naturalKeys && columnNameTerms(rules.namePattern).length === 0;
}

/** What the tables show, in a few words (the View button's hover text). */
export function describeColumns(level: TableDetail | null, filter: ColumnFilter | null): string {
  if (level === null) return '';
  if (level === 'all') return 'All';
  if (level === 'name') return 'Names only';
  if (filter === null) return 'Keys';
  const rules = rulesOf(level, filter);
  const parts = [
    ...COLUMN_FILTER_RULES.filter((r) => rules[r.key]).map((r) => r.badge),
    ...columnNameTerms(rules.namePattern),
  ];
  return parts.length > 0 ? parts.join(', ') : 'Names only';
}

const NO_NODES: never[] = [];

export function ColumnChoice() {
  const level = useEditorStore((s) => s.tableDetail ?? null);
  const filter = useEditorStore((s) => s.columnFilter ?? null);
  const setColumnFilter = useEditorStore((s) => s.setColumnFilter);
  const setTableDetail = useEditorStore((s) => s.setTableDetail);
  const nodes = useEditorStore((s) => s.nodes ?? NO_NODES);
  const current = rulesOf(level, filter);

  // The box keeps its own text and hands it on shortly after the last
  // keystroke, so a large diagram redraws once per pause, not once per letter.
  const [text, setText] = useState(filter?.namePattern ?? '');
  // Custom stays on while its rules are changed, even where they come to the
  // same as another choice (all three keys, or nothing ticked).
  const [custom, setCustom] = useState(false);
  const choice: Choice | null = custom || (level === 'keys' && filter !== null) ? 'custom' : level;
  const timerRef = useRef<number | null>(null);
  const cancelTimer = () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  /** Go to a level, only when it is a change: choosing the level already on would close the opened tables. */
  const goTo = useCallback(
    (next: TableDetail) => {
      if ((useEditorStore.getState().tableDetail ?? null) !== next) setTableDetail(next);
    },
    [setTableDetail],
  );

  /**
   * Show the columns `rules` match: every column when the pattern matches
   * every name, names only when no rule is on, otherwise the `keys` level
   * under that filter. At `all` the filter keeps only the key ticks, so a
   * later move to `keys` never carries a `*` that shows everything.
   */
  const apply = useCallback(
    (rules: Rules) => {
      if (matchesEveryName(rules.namePattern)) {
        setColumnFilter(normaliseColumnFilter({ ...rules, namePattern: '' }));
        goTo('all');
      } else if (hasNoRule(rules)) {
        setColumnFilter(null);
        goTo('name');
      } else {
        setColumnFilter(rules);
        goTo('keys');
      }
    },
    [goTo, setColumnFilter],
  );

  const commitText = useCallback(
    (value: string) => {
      cancelTimer();
      const state = useEditorStore.getState();
      const latest = rulesOf(state.tableDetail ?? null, state.columnFilter ?? null);
      if (latest.namePattern !== value) apply({ ...latest, namePattern: value });
    },
    [apply],
  );

  // A pattern still waiting when the menu closes is applied, not dropped.
  const textRef = useRef(text);
  textRef.current = text;
  const commitRef = useRef(commitText);
  commitRef.current = commitText;
  useEffect(() => () => {
    if (timerRef.current !== null) commitRef.current(textRef.current);
  }, []);

  const onTextChange = (value: string) => {
    setText(value);
    cancelTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      commitText(value);
    }, COLUMN_PATTERN_DEBOUNCE_MS);
  };

  const toggleRule = (key: KeyRule) => {
    // The pattern as typed, in case its pause has not run out yet.
    cancelTimer();
    apply({ ...current, namePattern: text, [key]: !current[key] });
  };

  const choose = (next: Choice) => {
    cancelTimer();
    setCustom(next === 'custom');
    // All and Names only keep the rules, so Custom comes back to them.
    if (next === 'keys') setColumnFilter(null);
    setText(next === 'keys' ? '' : filter?.namePattern ?? '');
    goTo(next === 'custom' ? 'keys' : next);
  };

  // Where the choice lands: the same call every table makes for its rows.
  const summary = useMemo(() => {
    let columns = 0;
    let tables = 0;
    let total = 0;
    for (const node of nodes) {
      if (node.type !== 'model') continue;
      const data = node.data as { columns?: unknown; isStub?: boolean };
      if (!Array.isArray(data.columns)) continue;
      total++;
      const shown = resolveVisibleColumns({
        columns: data.columns,
        isStub: data.isStub,
        tableDetail: level ?? 'all',
        columnFilter: filter,
      }).columns.length;
      columns += shown;
      if (shown > 0) tables++;
    }
    return { columns, tables, total };
  }, [nodes, level, filter]);

  return (
    <div className="view-menu__group">
      <span className="view-menu__label">Columns</span>
      <Segmented label="Columns" options={CHOICES} value={choice} onChange={choose} />
      {choice === 'custom' && (
        <div className="view-menu__custom">
          {COLUMN_FILTER_RULES.map((rule) => (
            <label key={rule.key} className="view-menu__rule">
              <input
                type="checkbox"
                className="view-menu__checkbox"
                checked={current[rule.key]}
                onChange={() => toggleRule(rule.key)}
              />
              <span className="view-menu__rule-label">{rule.label}</span>
              <span className="view-menu__badge" aria-hidden="true">{rule.badge}</span>
            </label>
          ))}
          <label className="view-menu__rule">
            <span>Name matches</span>
            <input
              type="text"
              className="view-menu__input"
              value={text}
              maxLength={COLUMN_NAME_PATTERN_MAX}
              placeholder="date, *_at"
              title="Matches anywhere in a column's name. Separate names with commas; * stands for any text, ? for one character."
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => onTextChange(e.target.value)}
              onBlur={() => commitText(text)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitText(text);
                // The caret keys stay in the box (the canvas has shortcuts of its own).
                e.stopPropagation();
              }}
            />
          </label>
        </div>
      )}
      <span className="view-menu__summary" role="status">
        {summary.columns} {summary.columns === 1 ? 'column' : 'columns'} in{' '}
        {summary.tables === summary.total ? '' : `${summary.tables} of `}{summary.total} {summary.total === 1 ? 'table' : 'tables'}
      </span>
    </div>
  );
}
