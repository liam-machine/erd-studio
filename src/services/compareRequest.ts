/**
 * The request Compare writes for the user's AI assistant: the dbt changes
 * they ticked, in plain words, grouped by the files they belong in. ERD
 * Studio never edits a dbt file itself; the user sends this text.
 *
 * Pure: no I/O and no `vscode`. The changes come from the sync plan
 * (`buildSyncPlan`), whose action reference (SYNC.md) is what each line here
 * says in one sentence.
 */

import type { ColumnResolution, RelationshipResolution, SyncPlan, TableContext } from '../types/syncPlan';

/** One line of text, whatever a name or a type held. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

const typed = (c: ColumnResolution): string => {
  const type = oneLine(c.resolvedDataType ?? '');
  return type ? `${oneLine(c.columnName)} (${type})` : oneLine(c.columnName);
};

function columnLine(c: ColumnResolution): string | null {
  switch (c.action) {
    case 'add-column-to-physical': return `Add column ${typed(c)}`;
    case 'remove-column-from-physical': return `Remove column ${oneLine(c.columnName)} (ask me first)`;
    case 'update-type-in-physical':
      if (!c.resolvedDataType) return null;
      return c.discrepancyStatus === 'undeclared'
        ? `Give ${oneLine(c.columnName)} the type ${oneLine(c.resolvedDataType)}`
        : `Change ${oneLine(c.columnName)} to ${oneLine(c.resolvedDataType)}`;
    default: return null;
  }
}

function relationshipLine(r: RelationshipResolution, plan: SyncPlan): string | null {
  const composite = r.pairs && r.pairs.length > 1 ? r.pairs : null;
  const from = composite ? `(${composite.map((p) => p.fromColumn).join(', ')})` : r.fromColumn;
  const to = composite ? `${r.toModel} (${composite.map((p) => p.toColumn).join(', ')})` : r.toModel;
  const link = oneLine(`${from} → ${to}`);
  if (r.action === 'add-relationship-test-to-physical') {
    return composite
      ? `Add a foreign key test on the columns together: ${link}. A plain relationships test checks one column, so use the project's own way of testing several, or ask me`
      : `Add a relationships test: ${link}`;
  }
  if (r.action === 'remove-relationship-test-from-physical') return `Remove the relationships test: ${link} (ask me first)`;
  if (r.action === 'update-cardinality-in-physical') {
    const cardinality = r.groundTruth === plan.sourceStage ? r.sourceCardinality : r.targetCardinality;
    if (cardinality === 'one-to-one') return `Add a unique test on ${oneLine(r.fromColumn)}, because ${link} is one-to-one`;
    if (cardinality === 'many-to-one') return `Remove the unique test on ${oneLine(r.fromColumn)}, because ${link} is many-to-one`;
    if (cardinality === 'one-to-many') return `Remove the unique test on ${oneLine(`${r.toModel}.${r.toColumn}`)}, because ${link} is one-to-many`;
    return `${link} is many-to-many in the design, which a relationships test cannot say: tell me how you would check it`;
  }
  return null;
}

/** "models/gold/x.sql and .yml": the table's dbt files, or null when it has none yet. */
function filesOf(context: TableContext | undefined): string | null {
  const sql = context?.dbtSqlPath ?? null;
  const yml = context?.dbtSchemaPath ?? null;
  if (!sql) return yml;
  if (!yml) return sql;
  const ext = /\.ya?ml$/i.exec(yml)?.[0];
  return ext && yml.slice(0, -ext.length) === sql.replace(/\.sql$/i, '') ? `${sql} and ${ext}` : `${sql} and ${yml}`;
}

export interface CompareRequest {
  /** What the user sends to their assistant. */
  text: string;
  /** How many changes it asks for (a new model counts once, whatever its columns). */
  changes: number;
}

/** The request for the dbt side of `plan`. `changes` is 0 when there is nothing to ask for. */
export function buildCompareRequest(plan: SyncPlan): CompareRequest {
  const byTable = new Map<string, { created: boolean; lines: string[] }>();
  const linesOf = (table: string): { created: boolean; lines: string[] } => {
    const held = byTable.get(table) ?? { created: false, lines: [] };
    byTable.set(table, held);
    return held;
  };
  for (const m of plan.models) {
    if (m.action === 'add-to-physical') {
      const entry = linesOf(m.modelName);
      entry.created = true;
      const columns = plan.columns.filter((c) => c.modelName === m.modelName && c.action === 'add-column-to-physical');
      entry.lines.push(`Create this model${columns.length > 0 ? ` with the columns ${columns.map(typed).join(', ')}` : ''}. Show me the SQL before you save it`);
    } else if (m.action === 'remove-from-physical') {
      linesOf(m.modelName).lines.push('Remove this model (ask me first)');
    }
  }
  for (const c of plan.columns) {
    // A new model's columns are in the line that creates it.
    if (byTable.get(c.modelName)?.created) continue;
    const line = columnLine(c);
    if (line) linesOf(c.modelName).lines.push(line);
  }
  for (const r of plan.relationships) {
    const line = relationshipLine(r, plan);
    if (line) linesOf(r.fromModel).lines.push(line);
  }

  const tables = [...byTable].filter(([, { lines }]) => lines.length > 0);
  const changes = tables.reduce((n, [, { lines }]) => n + lines.length, 0);
  const which = changes === 1 ? 'this 1 change' : `these ${changes} changes`;
  const text = [
    `Update this dbt project to match the ERD Studio design “${oneLine(plan.domain)}”. Make only ${which}, and leave the design files alone.`,
    ...tables.map(([table, { created, lines }]) => {
      const files = created ? null : filesOf(plan.modelContext[table]);
      const heading = files ? `${oneLine(table)}: ${files}` : `${oneLine(table)}${created ? ' (no dbt model yet)' : ''}`;
      return [heading, ...lines.map((line) => `- ${line}`)].join('\n');
    }),
    'If a new column has no obvious source in the SQL, ask me where it comes from.',
  ].join('\n\n');
  return { text: `${text}\n`, changes };
}
