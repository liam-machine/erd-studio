/**
 * `readRelationshipsDbml` (and the relationships writer's own reads of a
 * file's tree) lex and parse a file (`parseSyntax`) instead of compiling it:
 * a compile also binds every `use` line and interprets the file, which on a
 * 30,000-Ref file is most of the time and about 170 bytes of heap per
 * character, then kept in the compile cache. The reader reads only the tree
 * and the syntax errors, so the reading is the same exactly when both
 * routes give the same tree and the same syntax errors: held here for every
 * `.dbml` file in the repository's fixtures and examples and broken copies
 * of them, with every parser release the storage readers support.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

import { compileOne, parseSyntax, clearCompileCaches, topLevel, elementType, type AstNode } from '../../src/dbml/parser';
import { STORAGE_PARSERS } from '../dbmlParsers';

const REPO = path.resolve(__dirname, '../../../..');

function dbmlFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.git')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.dbml$/i.test(e.name) && fs.statSync(p).size < 200_000) out.push(p);
    }
  };
  for (const root of ['docs/examples', 'test/fixtures', 'packages/core/test']) walk(path.join(REPO, root));
  return out.sort();
}

/** A broken copy of `text`: deterministic cuts and insertions, so syntax errors of many kinds turn up. */
function broken(text: string, seed: number): string {
  let a = seed >>> 0;
  const random = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let s = text;
  for (let i = 0; i < 2; i++) {
    const at = Math.floor(random() * Math.max(1, s.length));
    const pieces = ['{', '}', '"', "'", '>', '-', '.', '\n', 'Ref ', ':', '[', '(', ',', '/*', '`', '?'];
    s = random() < 0.5 ? s.slice(0, at) + s.slice(at + 1 + Math.floor(random() * 4)) : s.slice(0, at) + pieces[Math.floor(random() * pieces.length)] + s.slice(at);
  }
  return s;
}

/** What a reader reads of a tree: each top-level node's kind, keyword and offsets, recursively for a Ref. */
function shape(node: AstNode | undefined, depth = 0): unknown {
  if (!node || typeof node !== 'object' || depth > 12) return null;
  const out: Record<string, unknown> = { kind: node.kind, start: node.start, end: node.end, fullEnd: node.fullEnd };
  for (const key of ['type', 'op', 'variable', 'importKind', 'importPath']) if (node[key]?.value !== undefined) out[key] = node[key].value;
  for (const key of ['body', 'name', 'callee', 'leftExpression', 'rightExpression', 'expression', 'specifiers', 'elementList']) {
    const child = node[key];
    if (Array.isArray(child)) out[key] = child.map((c: AstNode) => shape(c, depth + 1));
    else if (child && typeof child === 'object') out[key] = shape(child, depth + 1);
  }
  return out;
}

describe('a lex and parse reads a relationships file as a compile did', () => {
  const files = dbmlFiles();

  it('finds the repository\'s DBML files', () => {
    expect(files.length).toBeGreaterThan(100);
  });

  for (const [label, parser] of STORAGE_PARSERS) {
    it(`the same tree and the same syntax errors, every file and broken copies (${label})`, () => {
      let compared = 0;
      for (const file of files) {
        const text = fs.readFileSync(file, 'utf-8');
        for (const variant of [text, broken(text, 1), broken(text, 2), broken(text, 3)]) {
          const compiled = compileOne(variant, parser);
          const parsed = parseSyntax(variant, parser);
          const syntax = compiled.errors.filter((d) => d.errorClass === 'syntax');
          expect(parsed.errors.filter((d) => d.errorClass === 'syntax'), file).toEqual(syntax);
          expect(topLevel(parsed.ast).map((n) => shape(n)), file).toEqual(topLevel(compiled.ast).map((n) => shape(n)));
          compared++;
        }
        clearCompileCaches();
      }
      expect(compared).toBe(files.length * 4);
    }, 120_000);
  }

  it('the Ref nodes the writer splices at sit at the same offsets', () => {
    const text = 'Ref: gold.a.x >? gold.b.id\nRef "role": gold.a.(p, q) > gold.c.(id, id2)\n// erd-studio pending: Ref: a.y > b.id\n';
    const refs = (ast: AstNode): number[] => topLevel(ast).filter((n) => elementType(n)?.toLowerCase() === 'ref').map((n) => n.start);
    expect(refs(parseSyntax(text).ast)).toEqual(refs(compileOne(text).ast));
  });
});
