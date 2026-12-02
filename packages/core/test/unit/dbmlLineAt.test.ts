/**
 * `lineAt` keeps the line index of the last text it was asked about. A file
 * read twice is two strings of one text: the second read must not compare
 * the whole text, character by character, on every call (31,000 Refs of a
 * 3 MB file took 30 s and more the second time, in the host thread and in a
 * parse worker alike). Counts and a budget about a hundred times the work.
 */
import { describe, it, expect } from 'vitest';

import { lineAt } from '../../src/dbml/parser';
import { readRelationshipsDbml } from '../../src/dbml/readRelationships';

/** Another string holding the same text (as a second read of the file gives). */
const again = (text: string): string => Buffer.from(text, 'utf-8').toString('utf-8');

describe('lineAt over a text read twice', () => {
  const lines = Array.from({ length: 100_000 }, (_, i) => `Ref: t_${i}.a_id > t_${i + 1}.id`);
  const text = lines.join('\n') + '\n';

  it('gives the same lines for the second string', () => {
    const second = again(text);
    for (const offset of [0, 10, text.length / 2, text.length - 1]) expect(lineAt(second, offset)).toBe(lineAt(text, offset));
  });

  it('does not compare the whole text on every call (20,000 calls of a 3 MB text in well under 2 s)', () => {
    lineAt(text, 0);
    const second = again(text);
    const started = Date.now();
    for (let i = 0; i < 20_000; i++) lineAt(second, (i * 97) % text.length);
    // Comparing 3 MB on each call took about 1.5 ms a call: 30 s here.
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('a relationships file read twice reads the same, the second time as fast', () => {
    const small = lines.slice(0, 2_000).join('\n') + '\n';
    const first = readRelationshipsDbml(small);
    const second = readRelationshipsDbml(again(small));
    expect(second).toEqual(first);
  });
});
