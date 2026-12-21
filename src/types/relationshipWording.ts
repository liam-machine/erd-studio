/**
 * The words for a relationship's direction and cardinality that the canvas
 * (the New / Edit Relationship dialog, `webview/lib/relationshipDialog.ts`,
 * which re-exports them unchanged) and the host (Suggest Relationships'
 * "Which way does this relationship point?") both say. One copy, so the two
 * never drift. No `vscode`, no DOM: shared by both tsconfigs.
 */

/** `model.column`, or `model.(a, b)` for a composite. */
export function describeEnd(model: string, columns: readonly string[]): string {
  return columns.length === 1 ? `${model}.${columns[0]}` : `${model}.(${columns.join(', ')})`;
}

/** `column`, or `(a, b)` for a composite. */
export const columnsText = (columns: readonly string[]): string => (columns.length === 1 ? columns[0] : `(${columns.join(', ')})`);

/** A relationship's ends, as the canvas menu words them. `pairs` holds every column pair of a composite key. */
interface RelationshipEnds {
  fromModel: string;
  fromColumn: string;
  toModel: string;
  toColumn: string;
  cardinality: string;
  pairs?: ReadonlyArray<{ fromColumn: string; toColumn: string }>;
}

/** How many rows of one table go with how many of the other: "Many fct_order to one dim_customer", the many side first. */
export function relationshipSentence({ fromModel, toModel, cardinality }: RelationshipEnds): string {
  switch (cardinality) {
    case 'one-to-many': return `Many ${toModel} to one ${fromModel}`;
    case 'one-to-one': return `One ${fromModel} to one ${toModel}`;
    case 'many-to-many': return `Many ${fromModel} to many ${toModel}`;
    default: return `Many ${fromModel} to one ${toModel}`;
  }
}

/** Which column points to which: "customer_key points to customer_key", the foreign key first. */
export function relationshipColumnsSentence(rel: RelationshipEnds): string {
  const pairs = rel.pairs && rel.pairs.length > 0 ? rel.pairs : [rel];
  const from = columnsText(pairs.map((p) => p.fromColumn));
  const to = columnsText(pairs.map((p) => p.toColumn));
  if (rel.cardinality === 'many-to-many') return `${from} matches ${to}`;
  return rel.cardinality === 'one-to-many' ? `${to} points to ${from}` : `${from} points to ${to}`;
}

/** One of the two choices the dialog offers when nothing says which side holds the foreign key. */
export interface DirectionChoice {
  text: string;
  detail: string;
}

/**
 * The choice "`from` holds the foreign key", named after the models: "Each
 * fct_order row points to one dim_customer", "fct_order holds dim_customer's
 * key" for a one-to-one, or "Each employee row's manager_id points to one
 * employee_id" for a self-reference.
 */
export function directionChoice(
  from: { model: string; columns: readonly string[] },
  to: { model: string; columns: readonly string[] },
  cardinality: string,
): DirectionChoice {
  const detail = `${describeEnd(from.model, from.columns)} → ${describeEnd(to.model, to.columns)}`;
  if (from.model.toLowerCase() === to.model.toLowerCase()) {
    return { text: `Each ${from.model} row's ${columnsText(from.columns)} points to one ${columnsText(to.columns)}`, detail };
  }
  if (cardinality === 'one-to-one') return { text: `${from.model} holds ${to.model}'s key`, detail };
  return { text: `Each ${from.model} row points to one ${to.model}`, detail };
}

// About what the relationship means, not where it is saved: the Ref (or yml entry) records it either way.
export const DIRECTION_QUESTION = 'Which way does this relationship point?';
export const DIRECTION_MISSING_HINT = "Pick one: neither table marks these columns as its key, and dbt has no test to tell. Once a table's primary key is marked, ERD Studio works this out itself.";
/** The same hint in a folder with no dbt project, where no dbt test could tell. */
export const DIRECTION_MISSING_HINT_LOGICAL = "Pick one: neither table marks these columns as its key. Once a table's primary key is marked, ERD Studio works this out itself.";

/** The one vocabulary for a cardinality's name, used by every menu and dialog. */
export const CARDINALITY_NAMES: Record<'many-to-one' | 'one-to-many' | 'one-to-one' | 'many-to-many', string> = {
  'many-to-one': 'Many-to-one',
  'one-to-many': 'One-to-many',
  'one-to-one': 'One-to-one',
  'many-to-many': 'Many-to-many',
};
