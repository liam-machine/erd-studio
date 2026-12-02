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
import { readRelationshipsDbml } from '../../src/dbml/readRelationships';
import { refEndsDbml } from '../../src/dbml/writeRelationships';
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

/**
 * Where the parser throws. A compile ran the lexer and parser, then bound
 * the file's `use` lines and interpreted it; a lex and parse runs the same
 * lexer and parser and stops there. So the new route can stop reading only
 * where the parser itself throws, which the old one did first, and the only
 * difference would be an input that bound or interpreted with an exception
 * where it parsed without one. None was found (2026-12, about 35,000 inputs
 * per parser release: the repository's files, broken copies of them, token
 * soup and hand-made `use`, Ref and element forms); the only exception
 * either route raised is a stack overflow on deeply nested input, raised in
 * the parser by both. Either way the reading is the one the reader always
 * gave a parser that stopped: unreadable, "The DBML parser stopped".
 */
describe('where the parser throws, the reading is what it was', () => {
  /** Inputs the binder and interpreter see more of than the parser: `use` lines, names declared twice, elements a relationships file should not hold. */
  const bindingForms = [
    "use * from './x'\nRef: a.b > c.d\n",
    "use { table a } from './missing'\nRef: a.b > c.d\n",
    "use { table a as b } from '../../../../x'\nRef: b.id > a.id\n",
    "use { schema s } from './x'\nRef: s.a.b > s.c.d\n",
    "use { table a } from './x'\nuse { table a } from './y'\nRef: a.b > c.d\n",
    'Ref: a.b > a.b\nRef: a.b > a.b\n',
    'Ref name: a.b - c.d\nRef name: a.b - c.d\n',
    'Table a as A { b int }\nTable c as A { d int }\nRef: A.b > A.d\n',
    'TablePartial p { id int }\nTable a { ~p }\nRef: a.id > b.id\n',
    'Table a { id int [ref: > b.id] }\nEnum e { x y }\nTableGroup g { a b }\nRef: a.id > b.id\n',
    'Ref: a.b > c.d [delete: cascade, update: no action, color: #fff]\n',
  ];
  /** Nested deep enough that the parser's recursion overflows the stack, in either route, wherever the limit lies. */
  const deep = [
    `Ref: a.b > ${'('.repeat(100_000)}c.d${')'.repeat(100_000)}\n`,
    `Table a ${'{'.repeat(100_000)}\n`,
    `Ref: a.b ${'> '.repeat(100_000)} c.d\n`,
  ];
  const throws = (fn: () => unknown): boolean => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };

  for (const [label, parser] of STORAGE_PARSERS) {
    it(`binding forms: neither route throws, and the tree is the compile's (${label})`, () => {
      for (const text of bindingForms) {
        expect(throws(() => compileOne(text, parser)), text).toBe(false);
        const parsed = parseSyntax(text, parser);
        expect(topLevel(parsed.ast).map((n) => shape(n)), text).toEqual(topLevel(compileOne(text, parser).ast).map((n) => shape(n)));
        expect(readRelationshipsDbml(text, parser).readable, text).toBe(true);
        clearCompileCaches();
      }
    });
  }

  it('deep nesting: both routes throw, and the reading is the parser-stopped refusal it always was', () => {
    for (const text of deep) {
      expect(throws(() => compileOne(text)), text.slice(0, 20)).toBe(true);
      expect(throws(() => parseSyntax(text)), text.slice(0, 20)).toBe(true);
      const reading = readRelationshipsDbml(text);
      expect(reading).toEqual({
        readable: false,
        refs: [],
        problems: [{ severity: 'error', code: 1000, message: expect.stringMatching(/^The DBML parser stopped: /) }],
      });
      // The writer's own read of the tree gives no Ref ends, as before.
      expect(refEndsDbml(text)).toEqual([]);
      clearCompileCaches();
    }
  });
});

