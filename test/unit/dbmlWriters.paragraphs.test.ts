/**
 * #397: an edit of a large relationships file ERD Studio found or wrote in
 * the canonical layout lays out only the paragraphs it touched
 * (`formatTouchedParagraphs` in `src/services/dbmlWriters.ts`). It must write
 * exactly what laying out the whole file writes (`formatTouchedLines`), or
 * decline. This is the differential check: every repository `.dbml`, put in
 * the canonical layout, with generated edits (a Ref added, its cardinality
 * changed, one removed, a table renamed everywhere, a new `use` line, a new
 * group of Refs), laid out both ways.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { formatDbml } from '@erd-studio/core/dbml';

import { _formatTouchedBothWaysForTest } from '../../src/services/dbmlWriters';
import { linesOf } from '../../src/services/lineDiff';

const REPO = path.resolve(__dirname, '../..');

function walk(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.name.endsWith('.dbml')) out.push(p);
  }
}

/** Every repository `.dbml` in the canonical layout (those the formatter declines are left out). */
function canonicalCorpus(): Array<{ name: string; text: string }> {
  const files: string[] = [];
  walk(path.join(REPO, 'test/fixtures'), files);
  walk(path.join(REPO, 'packages/core/test'), files);
  return files.sort().flatMap((file) => {
    const result = formatDbml(fs.readFileSync(file, 'utf-8'));
    return result.skipped ? [] : [{ name: path.relative(REPO, file), text: result.text }];
  });
}

/** Up to `n` indexes spread over `0..length-1`. */
const spread = (length: number, n: number): number[] =>
  length === 0 ? [] : [...new Set(Array.from({ length: Math.min(n, length) }, (_, k) => Math.floor((k * length) / Math.min(n, length))))];

/** Generated edits of `text`: each a new text, as a writer's splice would leave it (no layout of its own). */
function editsOf(text: string): Array<{ kind: string; out: string }> {
  const lines = linesOf(text);
  const out: Array<{ kind: string; out: string }> = [];
  const refLines = lines.map((l, i) => [l, i] as const).filter(([l]) => /^Ref\b/.test(l)).map(([, i]) => i);
  const useLines = lines.map((l, i) => [l, i] as const).filter(([l]) => /^use \{/.test(l)).map(([, i]) => i);
  const at = (i: number, insert: string): string => [...lines.slice(0, i), insert, ...lines.slice(i)].join('');
  for (const i of spread(refLines.length, 4).map((k) => refLines[k])) {
    out.push({ kind: 'add a Ref', out: at(i + 1, 'Ref: zz_new_owner_table.some_column >? zz_target.id\n') });
    out.push({ kind: 'change cardinality', out: [...lines.slice(0, i), lines[i].replace(/ >\? | > | <> | - /, ' -  '), ...lines.slice(i + 1)].join('') });
    out.push({ kind: 'remove a Ref', out: [...lines.slice(0, i), ...lines.slice(i + 1)].join('') });
    out.push({ kind: 'add a group of Refs', out: at(i + 1, '\nRef: zz_group.a_id >? zz_a.id\nRef:   zz_group.b_id >?   zz_b.id\n') });
  }
  for (const i of spread(useLines.length, 3).map((k) => useLines[k])) {
    out.push({ kind: 'add a use line', out: at(i + 1, "use { table crm.zz_a_much_longer_table_name } from '../tables/crm/zz_a_much_longer_table_name.dbml'\n") });
    // Shorter than its neighbours: padded to the group's widths.
    out.push({ kind: 'add a short use line', out: at(i + 1, "use { table zz } from 'zz.dbml'\n") });
  }
  // A rename cascade: one table name, everywhere it appears as a word.
  const name = /^(?:Ref:\s+|use \{ table )([\w.]+?)[.\s}]/m.exec(text)?.[1]?.split('.').pop();
  if (name && name.length > 2) out.push({ kind: 'rename a table everywhere', out: text.replace(new RegExp(`\\b${name}\\b`, 'g'), `${name}_renamed_longer`) });
  return out.filter((e) => e.out !== text);
}

/** A relationships file of the large-library shape: `use` lines, then a group of Refs per owner, in the canonical layout. */
function largeRelationshipsFile(): string {
  const uses: string[] = [];
  const groups: string[] = [];
  for (let i = 0; i < 400; i++) {
    const t = `entity_${String(i).padStart(4, '0')}`;
    uses.push(`use { table crm.${t} } from '../tables/crm/${t}.dbml'`);
    groups.push(Array.from({ length: 6 }, (_, r) => `Ref: crm.${t}.ref_${r} >? crm.entity_${String((i * 7 + r * 13 + 1) % 400).padStart(4, '0')}.id`).join('\n'));
  }
  const result = formatDbml(`// ERD Studio relationships: Refs only.\n${uses.join('\n')}\n\n${groups.join('\n\n')}\n`);
  if (result.skipped) throw new Error('the large file does not format');
  return result.text;
}

describe('laying out only the paragraphs an edit touched writes what laying out the whole file writes (#397)', () => {
  const corpus = [...canonicalCorpus(), { name: 'a large relationships file', text: largeRelationshipsFile() }];
  let compared = 0;

  it('finds the corpus', () => {
    expect(corpus.length).toBeGreaterThan(120);
  });

  it.each(corpus.map((c) => [c.name, c] as const))('%s', (_name, { text }) => {
    for (const edit of editsOf(text)) {
      const { whole, paragraphs } = _formatTouchedBothWaysForTest(text, edit.out, 'file.dbml');
      if (paragraphs === undefined) continue;
      compared++;
      expect({ kind: edit.kind, out: paragraphs }).toEqual({ kind: edit.kind, out: whole });
    }
  });

  it('compared enough edits laid out by paragraphs', () => {
    // Most of the corpus is diagrams and tables, whose edits often decline (an indented paragraph start).
    expect(compared).toBeGreaterThan(100);
  });
});
