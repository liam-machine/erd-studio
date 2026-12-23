/**
 * The words of the canvas's removal toast ("Removed dim_store from this
 * diagram." with Undo and Delete File Too…) and of the question that follows
 * the second. Pure: `SemanticEditorProvider` decides what was removed.
 */

/** What one removal took off the canvas. */
export interface RemovedItems {
  /** The names of the tables removed from the diagram. */
  tables: readonly string[];
  /** The two tables each removed relationship joined. */
  relationships: ReadonlyArray<{ fromModel: string; toModel: string }>;
  /** How many notes went. */
  notes: number;
  /** How many relationships went with the tables, because this diagram's file was where they were kept (a YAML/JSON diagram). */
  withTables?: number;
}

const counted = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What was removed, in one sentence. */
export function removedMessage({ tables, relationships, notes, withTables = 0 }: RemovedItems): string {
  if (relationships.length === 0 && notes === 0) {
    const theirs = withTables > 0 ? ` and ${tables.length === 1 ? 'its' : 'their'} ${counted(withTables, 'relationship')}` : '';
    return `Removed ${tables.length === 1 ? tables[0] : counted(tables.length, 'table')}${theirs} from this diagram.`;
  }
  if (tables.length === 0 && notes === 0 && relationships.length === 1) {
    const [{ fromModel, toModel }] = relationships;
    return fromModel === toModel
      ? `Removed the relationship from ${fromModel} to itself.`
      : `Removed the relationship between ${fromModel} and ${toModel}.`;
  }
  if (tables.length === 0 && relationships.length === 0 && notes === 1) return 'Removed the note.';
  const parts = [
    ...(tables.length > 0 ? [counted(tables.length, 'table')] : []),
    ...(relationships.length > 0 ? [counted(relationships.length, 'relationship')] : []),
    ...(notes > 0 ? [counted(notes, 'note')] : []),
  ];
  const last = parts.pop()!;
  return `Removed ${parts.length > 0 ? `${parts.join(', ')} and ${last}` : last}.`;
}

/** The toast's Undo, pressed after something else changed the diagram. */
export const REMOVAL_UNDO_GONE = 'The diagram has changed since. Use Undo in the toolbar to step back through the changes.';

/** Delete File Too…: the question, and what it says under it. `cascade` is `describeDbmlDeleteCascade`'s sentence, or empty. */
export function deleteFilesQuestion(tables: readonly string[], cascade: string): { message: string; detail: string; confirm: string } {
  const single = tables.length === 1;
  return {
    message: single ? `Delete the table file of ${tables[0]}?` : `Delete the files of ${tables.length} tables?`,
    detail: `${single ? 'The table is' : 'The tables are'} off this diagram already. ${single ? 'Its file is' : 'Their files are'} still in the Table Library for other diagrams.${cascade}`,
    confirm: single ? 'Delete Table File' : 'Delete Table Files',
  };
}
