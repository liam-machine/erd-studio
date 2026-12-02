/**
 * The lazy chunker (`chunksOf` in src/services/dbmlFileCompile.ts) builds
 * each chunk from a skeleton of the file instead of a character array of the
 * whole file. Its chunks must be byte for byte the ones the 2.0.12 chunker
 * built (kept as `referenceChunksOf` in helpers/dbmlFileChunksReference.ts):
 * the same count, the same texts, the same `use` lines, in the same order, so
 * every compile, and so every diagnostic, is the same. Checked on every
 * `.dbml` file in the repo at several chunk sizes, on hand-written shapes
 * (CRLF, BOM, tabs, Refs over several lines or several on one line,
 * comments, `Ref { }` blocks, composites, quoted names, syntax errors, line
 * separators) and on random texts with random ranges.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { chunksOf, emptyBlankLines, readFacts } from '../../src/services/dbmlFileCompile';
import type { FileFacts } from '../../src/services/dbmlFileCompile';
import { referenceChunksOf } from './helpers/dbmlFileChunksReference';

const ROOT = resolve(__dirname, '../..');
const SIZES = [1, 2, 3, 5, 24];

function dbmlFilesUnder(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) dbmlFilesUnder(p, out);
    else if (name.toLowerCase().endsWith('.dbml')) out.push(p);
  }
  return out;
}

/** Old and new chunks of one text, compared whole. Returns how many chunks it compared. */
function expectSameChunks(text: string, facts: FileFacts, chunkRefs: number, label: string): number {
  const reference = referenceChunksOf(text, facts, chunkRefs);
  const lazy = chunksOf(text, facts, chunkRefs);
  if (reference === null) {
    expect(lazy, `${label}: null`).toBeNull();
    return 0;
  }
  expect(lazy, `${label}: chunked`).not.toBeNull();
  expect(lazy!.count, `${label}: count`).toBe(reference.length);
  reference.forEach((chunk, i) => {
    const built = lazy!.chunk(i);
    // A plain comparison first (a failure message with 3 MB strings is unreadable).
    if (built.text !== chunk.text) expect.fail(`${label}: chunk ${i} text differs at ${[...built.text].findIndex((c, k) => c !== chunk.text[k])}`);
    expect(built.uses, `${label}: chunk ${i} uses`).toEqual(chunk.uses);
  });
  return reference.length;
}

/** readFacts as the compile calls it (a byte-order mark is taken off first). */
function factsOf(path: string, raw: string): { text: string; facts: FileFacts } {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return { text, facts: readFacts(path, text) };
}

/** The 2.0.12 column of each Ref (a scan of the line starts per Ref). */
function referenceColumns(text: string, facts: FileFacts): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  return facts.refs.map((r) => {
    let at = r.start;
    while (at < text.length && /\s/.test(text[at])) at++;
    const line = starts.findIndex((s, i) => s <= at && (starts[i + 1] ?? Infinity) > at);
    return at - (starts[line] ?? 0) + 1;
  });
}

describe('the lazy chunker builds the same chunks as the 2.0.12 chunker', () => {
  it('every .dbml file in the repo, at several chunk sizes', () => {
    const files = [
      ...dbmlFilesUnder(join(ROOT, 'docs')),
      ...dbmlFilesUnder(join(ROOT, 'test')),
      ...dbmlFilesUnder(join(ROOT, 'packages')),
    ];
    expect(files.length).toBeGreaterThan(300);
    let compared = 0;
    let chunkedFiles = 0;
    for (const file of files) {
      const { text, facts } = factsOf(relative(ROOT, file), readFileSync(file, 'utf8'));
      expect(facts.refColumns, file).toEqual(referenceColumns(text, facts));
      let any = 0;
      for (const size of SIZES) any += expectSameChunks(text, facts, size, `${relative(ROOT, file)} @${size}`);
      compared += any;
      if (any > 0) chunkedFiles++;
    }
    // Not vacuous: many files split, into many chunks.
    expect(chunkedFiles).toBeGreaterThan(40);
    expect(compared).toBeGreaterThan(600);
  });

  const t = (i: number): string => `t${String(i).padStart(2, '0')}`;
  const uses = (n: number, eol = '\n'): string => Array.from({ length: n }, (_, i) => `use { table ${t(i)} } from './${t(i)}.dbml'`).join(eol) + eol;
  const refs = (n: number, eol = '\n'): string => Array.from({ length: n }, (_, i) => `Ref: ${t(i)}.a_id > ${t((i + 1) % n)}.id`).join(eol) + eol;
  const shapes: Record<string, string> = {
    'plain': uses(12) + refs(12),
    'CRLF line endings': uses(12, '\r\n') + refs(12, '\r\n'),
    'a lone CR': uses(6, '\r') + refs(6, '\r'),
    'a byte-order mark': `\uFEFF${uses(8)}${refs(8)}`,
    'tabs and trailing blanks': uses(8).replace(/\n/g, ' \t \n') + refs(8).replace(/Ref/g, '\tRef').replace(/\n/g, '\t\n'),
    'blank and whitespace-only lines between': `${uses(8)}\n   \n\t\n${refs(8).replace(/\n/g, '\n  \n')}`,
    'Refs over several lines (Ref { } blocks)': uses(8) + Array.from({ length: 8 }, (_, i) => `Ref r${i} {\n  ${t(i)}.a_id > ${t((i + 1) % 8)}.id\n}`).join('\n') + '\n',
    'several Refs on one line': uses(8) + Array.from({ length: 4 }, (_, i) => `Ref { ${t(2 * i)}.a_id > ${t(2 * i + 1)}.id }  Ref { ${t(2 * i + 1)}.a_id > ${t(2 * i)}.id }`).join('\n') + '\n',
    'comments between and after Refs': uses(8) + refs(8).replace(/\n/g, ' // after\n// between\n/* block\n   comment */\n'),
    'a use block over several lines': `use {\n  table ${t(0)}\n} from './${t(0)}.dbml'\n${uses(8)}${refs(8)}`,
    'a use * line': `use * from './all.dbml'\n${uses(8)}${refs(8)}`,
    'a use line naming two tables over two lines': `use { table ${t(0)}\n  table ${t(1)} } from './x.dbml'\n${uses(8)}${refs(8)}`,
    'two use lines naming one table': `${uses(8)}use { table ${t(3)} } from './other.dbml'\n${refs(8)}`,
    'composite Refs': uses(8) + Array.from({ length: 8 }, (_, i) => `Ref: ${t(i)}.(a_id, b_id) > ${t((i + 1) % 8)}.(id, id2)`).join('\n') + '\n',
    'quoted and schema-qualified names': Array.from({ length: 8 }, (_, i) => `use { table gold."${t(i)} x" } from './${t(i)}.dbml'`).join('\n') + '\n'
      + Array.from({ length: 8 }, (_, i) => `Ref: gold."${t(i)} x"."a id" > gold."${t((i + 1) % 8)} x".id`).join('\n') + '\n',
    'a syntax error': `${uses(8)}${refs(8)}Ref: ((( broken\n`,
    'line and paragraph separators in comments': `${uses(8)}// a\u2028b\n${refs(8).replace(/\n/g, ' // x\u2029y\n')}`,
    'non-ASCII names': uses(8) + refs(8).replace(/a_id/g, 'café_id'),
    'no line break at the end': (uses(8) + refs(8)).trimEnd(),
    'a pending Ref comment': `${uses(8)}${refs(8)}// erd-studio pending: Ref: ${t(0)}.a_id > ${t(1)}.id\n`,
  };
  for (const [name, raw] of Object.entries(shapes)) {
    it(`hand-written: ${name}`, () => {
      const { text, facts } = factsOf('rel/x.dbml', raw);
      expect(facts.refColumns).toEqual(referenceColumns(text, facts));
      // The raw text too (a BOM and all), for the chunker alone.
      let compared = 0;
      for (const size of SIZES) {
        compared += expectSameChunks(text, facts, size, `${name} @${size}`);
        expectSameChunks(raw, readFacts('rel/x.dbml', raw), size, `${name} (raw) @${size}`);
      }
      // These cannot be split (a use line not whole on its line, a lone CR the line count does not see, no Refs read).
      const unsplittable = /syntax error|use block|over two lines|lone CR/.test(name);
      if (unsplittable) expect(compared, 'not chunked').toBe(0);
      else expect(compared, 'some chunks').toBeGreaterThan(0);
    });
  }
});

/** A seeded generator, so a failure repeats. */
function random(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = s;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

describe('random texts and ranges: the same chunks', () => {
  const PIECES = ['a', 'b', ' ', '  ', '\t', '\n', '\n', '\r\n', '\r', '\u2028', '\u2029', 'é', '\u{1F600}', 'Ref: x.a > y.b', '//c', '\n\n'];
  it('2,000 generated files', () => {
    let compared = 0;
    for (let seed = 1; seed <= 2000; seed++) {
      const next = random(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
      const separators = next() < 0.5; // half the files hold no U+2028 / U+2029 (the line path), half may (the character path)
      const lines: string[] = [];
      const lineCount = 4 + Math.floor(next() * 30);
      const useLines: number[] = [];
      for (let l = 0; l < lineCount; l++) {
        if (next() < 0.3) {
          useLines.push(l + 1);
          lines.push(`${pick(['', ' ', '\t'])}use { table n${Math.floor(next() * 6)} } from './n.dbml'${pick(['', ' // c', '  '])}`);
          continue;
        }
        let line = '';
        const pieces = Math.floor(next() * 8);
        for (let p = 0; p < pieces; p++) {
          const piece = pick(PIECES);
          if (piece.includes('\n') || piece.includes('\r') || (!separators && /[\u2028\u2029]/.test(piece))) continue;
          line += piece;
        }
        lines.push(line);
      }
      const eol = pick(['\n', '\r\n']);
      const text = lines.join(eol) + (next() < 0.5 ? eol : '');
      const starts = [0];
      for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
      const uses: FileFacts['uses'] = useLines.map((line) => {
        const m = /table (n\d)/.exec(text.slice(starts[line - 1], starts[line] ?? text.length))!;
        return { line, resolved: 'n.dbml', wildcard: false, tables: [m[1]] };
      });
      const refCount = 2 + Math.floor(next() * 12);
      const refs: FileFacts['refs'] = [];
      for (let r = 0; r < refCount; r++) {
        const start = Math.floor(next() * (text.length + 4)) - 2;
        const end = start + Math.floor(next() * 40) - 3;
        const a = `n${Math.floor(next() * 7)}`;
        const b = `n${Math.floor(next() * 7)}`;
        refs.push({
          owner: a, target: b, start, fullEnd: end, line: 1,
          relationships: [{ fromModel: a, fromColumn: 'x', toModel: b, toColumn: 'y', cardinality: 'many-to-one' }],
        } as FileFacts['refs'][number]);
      }
      const facts: FileFacts = { parses: true, uses, declares: [], outlined: true, pureRelationships: true, exotic: false, refs, refColumns: refs.map(() => 1) };
      for (const size of [1, 2, 4]) compared += expectSameChunks(text, facts, size, `seed ${seed} @${size}`);
    }
    expect(compared).toBeGreaterThan(5000);
  });

  it('emptyBlankLines is replace(/^[ \\t]+$/gm, "") on any text', () => {
    for (let seed = 1; seed <= 3000; seed++) {
      const next = random(seed);
      let text = '';
      const n = Math.floor(next() * 40);
      for (let i = 0; i < n; i++) text += ['', ' ', '\t', 'x', '\n', '\r', '\r\n', '\u2028', '\u2029', '\u00a0', '\v'][Math.floor(next() * 11)];
      expect(emptyBlankLines(text), JSON.stringify(text)).toBe(text.replace(/^[ \t]+$/gm, ''));
    }
  });
});
