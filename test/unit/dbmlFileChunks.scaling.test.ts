/**
 * A relationships file with tens of thousands of Refs is compiled in chunks
 * (`chunksOf`, src/services/dbmlFileCompile.ts). Each chunk is built only when
 * its compile is next, from a skeleton of the file: its work is the file's
 * line breaks (which keep every line number) plus its own Refs and `use`
 * lines, never a copy of the whole file. Until 2.0.12 every chunk was built
 * up front from a character array of the whole file, so a 3 MB file with
 * 31,000 Refs took 30 s and about 5 GB before the first compile.
 *
 * Counts are the main assertions (characters written per chunk, chunks built
 * before each compile); one wall-clock bound is secondary, so this file is in
 * test/timingTests.ts.
 */

import { describe, expect, it } from 'vitest';

import { DbmlFileCompileMemo, chunksOf, compileDbmlFilesSeparately, compileDbmlFilesSeparatelyAsync } from '../../src/services/dbmlFileCompile';
import type { DbmlChunkStats, FileFacts } from '../../src/services/dbmlFileCompile';

const name = (i: number): string => `tbl_${String(i).padStart(5, '0')}`;

/**
 * A generated relationships file (invented names): one `use` line per table,
 * then `refs` Refs, each from one table to another, with the facts the
 * compile would read from it (lines, spans and names), so no parse is needed.
 */
function relationshipsFile(tables: number, refs: number): { text: string; facts: FileFacts; lineBreaks: number } {
  const lines: string[] = ['// ERD Studio relationships (generated).'];
  const uses: FileFacts['uses'] = [];
  for (let t = 0; t < tables; t++) {
    lines.push(`use { table core.${name(t)} }        from '../tables/core/${name(t)}.dbml'`);
    uses.push({ line: lines.length, resolved: `core/tables/core/${name(t)}.dbml`, wildcard: false, tables: [name(t)] });
  }
  let offset = lines.reduce((n, l) => n + l.length + 1, 0);
  const stored: FileFacts['refs'] = [];
  for (let r = 0; r < refs; r++) {
    const from = name(r % tables);
    const to = name((r * 7 + 3) % tables);
    const line = `Ref: core.${from}.col_${r % 50} > core.${to}.id`;
    lines.push(line);
    stored.push({
      owner: from, target: to, ownerQualifier: 'core', targetQualifier: 'core', start: offset, fullEnd: offset + line.length, line: lines.length,
      relationships: [{ fromModel: from, fromColumn: `col_${r % 50}`, toModel: to, toColumn: 'id', cardinality: 'many-to-one' }],
    } as FileFacts['refs'][number]);
    offset += line.length + 1;
  }
  const text = `${lines.join('\n')}\n`;
  const facts: FileFacts = {
    parses: true, uses, declares: [], outlined: true, pureRelationships: true, exotic: false, refs: stored, refColumns: stored.map(() => 1),
  };
  return { text, facts, lineBreaks: lines.length };
}

describe('chunks of a large relationships file', () => {
  it('each chunk writes the file\'s line breaks and its own Refs and use lines, not a copy of the file', () => {
    for (const refs of [10_000, 20_000, 40_000]) {
      const { text, facts, lineBreaks } = relationshipsFile(2_000, refs);
      const stats: DbmlChunkStats = { built: 0, characters: 0 };
      const chunks = chunksOf(text, facts, 24, stats)!;
      expect(chunks).not.toBeNull();
      expect(chunks.count).toBeGreaterThanOrEqual(refs / 24);
      expect(stats.built).toBe(0); // planning builds no text
      const textLines = text.split('\n');
      const useLength = new Map(facts.uses.map((u) => [u.line, textLines[u.line - 1].length + 1]));
      for (let i = 0; i < chunks.count; i++) {
        const before = stats.characters;
        const chunk = chunks.chunk(i);
        const written = stats.characters - before;
        expect(stats.built).toBe(i + 1);
        expect(written).toBe(chunk.text.length);
        const ownRefs = facts.refs.slice(i * 24, (i + 1) * 24).reduce((n, r) => n + r.fullEnd - r.start, 0);
        const ownUses = chunk.uses.reduce((n, u) => n + (useLength.get(u.line) ?? 0), 0);
        // Every line break once, plus what the chunk keeps (a header comment line on top).
        expect(written, `chunk ${i}`).toBeLessThanOrEqual(lineBreaks + ownRefs + ownUses + 100);
      }
      // Before: every chunk was a copy of the whole file.
      expect(stats.characters).toBeLessThan((text.length * chunks.count) / 20);
    }
  });

  it('builds 40,000 Refs\' chunks in a few seconds (secondary: the counts above are the proof)', () => {
    const { text, facts } = relationshipsFile(2_000, 40_000);
    const started = performance.now();
    const chunks = chunksOf(text, facts)!;
    let total = 0;
    for (let i = 0; i < chunks.count; i++) total += chunks.chunk(i).text.length;
    expect(total).toBeGreaterThan(0);
    // About 0.5 s on a laptop; the 2.0.12 chunker took about 40 s on this file.
    expect(performance.now() - started).toBeLessThan(8_000);
  });
});

/** A small converted project around a relationships file the compile reads with the real parser. */
function project(tables: number, refs: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let t = 0; t < tables; t++) files[`core/tables/core/${name(t)}.dbml`] = `Table core.${name(t)} {\n  id int [pk]\n${Array.from({ length: 50 }, (_, c) => `  col_${c} int`).join('\n')}\n}\n`;
  const { text } = relationshipsFile(tables, refs);
  files['core/relationships/core.dbml'] = text;
  return files;
}

describe('the compile builds one chunk at a time', () => {
  const REL = 'core/relationships/core.dbml';

  it('each chunk is built only when its compile is next, and the memo keys are hashes', () => {
    const files = project(200, 2_000);
    // Small chunks (24 Refs, the size before #396), so the file is many of them.
    const memo = new DbmlFileCompileMemo(24);
    let relCompiles = 0;
    let checked = -1;
    compileDbmlFilesSeparately(files, Object.keys(files), (subset, entries) => {
      if (entries[0] === REL) {
        relCompiles++;
        // At the n-th chunk's compile, n chunks have been built: one alive at a time.
        expect(memo.chunkStats.built).toBe(relCompiles);
        expect(subset[REL].length).toBeLessThan(files[REL].length / 4);
      }
      return {};
    }, memo, { onChecking: ({ refs }) => { checked = refs; } });
    expect(relCompiles).toBeGreaterThan(80);
    expect(memo.chunkStats.built).toBe(relCompiles);
    expect(checked).toBe(2_000);
    for (const key of memo.results.keys()) expect(key).toMatch(/^[0-9a-f]{64}$/);
  });

  it('the asynchronous form yields while it builds chunks, not only between files', async () => {
    const files = project(200, 2_000);
    const memo = new DbmlFileCompileMemo(24);
    const builtAtPause: number[] = [];
    await compileDbmlFilesSeparatelyAsync(files, Object.keys(files), async () => { builtAtPause.push(memo.chunkStats.built); }, (_subset, entries) => {
      // A slow compile (2 ms), so a slice ends inside the file's chunks.
      if (entries[0] === REL) { const until = performance.now() + 2; while (performance.now() < until) { /* busy */ } }
      return {};
    }, memo);
    const during = new Set(builtAtPause.filter((n) => n > 0 && n < memo.chunkStats.built));
    expect(during.size).toBeGreaterThan(1);
  });
});

describe('the diagnostics do not depend on the chunk size (#396)', () => {
  it('the same list, in the same order, from chunks of 7, 24 and 120 Refs: each file\'s by position', () => {
    // 40 tables, 400 Refs: Ref r and Ref r + 200 have the same endpoints, so the file has 200 duplicate pairs,
    // some in one chunk (the compiler's own report) and some across chunks (the same-endpoints pass).
    const files = project(40, 400);
    const REL = 'core/relationships/core.dbml';
    const runs = [7, 24, 120].map((size) => compileDbmlFilesSeparately(files, Object.keys(files), undefined, new DbmlFileCompileMemo(size)));
    expect(runs[0][REL].length).toBeGreaterThanOrEqual(400);
    expect(runs[1]).toEqual(runs[0]);
    expect(runs[2]).toEqual(runs[0]);
    const at = runs[2][REL].map((d) => [d.line, d.column]);
    expect(at).toEqual([...at].sort((a, b) => a[0] - b[0] || a[1] - b[1]));
  }, 300_000);
});
