/**
 * Opening a diagram attaches only the Refs its tables may own, from only the
 * relationships files that may name them (`memberAttachment`'s
 * `refsMembersMayOwn`, `TableLibraryService.relationshipsFilesNaming`):
 * each member's relationships, and where each one is stored
 * (`relationshipHolders`: the copy kept, then every copy dropped), must be
 * exactly what the attach over the whole library gives, element for element,
 * in order. A property over generated libraries holding everything that
 * decides ownership: a link stored twice (the same way round, written the
 * other way round, and owned by the other table), composites, one-to-ones
 * of each direction kind (`?-`, `-?`, bare `-` either way round), DBML
 * aliases, pending lines, dangling ends, a table file and a relationships
 * file that do not read, and tables of one name in two schema folders.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fc from 'fast-check';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { TableLibraryService } from '../../src/services/logicalModelService';
import { refsMembersMayOwn } from '../../src/services/memberAttachment';
import { params, runs } from './generated/schemaArbitraries';

/** A small deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Schema folders, `<layer>/<schema>`; each has a relationships file named after its schema. */
const FOLDERS = ['gold/gold', 'gold/sales', 'silver/silver'];
const HEADER = '// ERD Studio relationships: Refs only.\n';

interface Library {
  root: string;
  /** Every name a member set may hold (table names, aliases, a name with no table). */
  names: string[];
  /** Each table's files (two for a name two schema folders share). */
  filesOf: Map<string, string[]>;
}

/**
 * Write a random library under a fresh folder. `addr` is in two schema
 * folders (`gold.addr`, `sales.addr`); the other tables in one each.
 */
function writeLibrary(seed: number): Library {
  const random = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-scoped-equality-'));
  const semantic = path.join(root, '.erd-studio');
  const write = (rel: string, text: string): string => {
    const file = path.join(semantic, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const tableRel = (folder: string, name: string): string => {
    const [layer, schema] = folder.split('/');
    return `${layer}/tables/${schema}/${name}.dbml`;
  };
  const count = 6 + Math.floor(random() * 10);
  const tables: Array<{ name: string; folder: string; schema: string }> = [];
  for (let i = 0; i < count; i++) {
    const folder = pick(FOLDERS);
    tables.push({ name: `t${i}`, folder, schema: folder.split('/')[1] });
  }
  tables.push({ name: 'addr', folder: 'gold/gold', schema: 'gold' }, { name: 'addr', folder: 'gold/sales', schema: 'sales' });
  const filesOf = new Map<string, string[]>();
  const aliases: string[] = [];
  for (const [i, t] of tables.entries()) {
    const composite = random() < 0.2;
    const alias = random() < 0.15 ? `A${i}` : undefined;
    if (alias) aliases.push(alias);
    // Many columns, so a member's own pairs rarely match another Ref's by chance (each rule must hold alone).
    const columns = ['id2', ...Array.from({ length: 8 }, (_, c) => `c${c}`), ...Array.from({ length: 8 }, (_, c) => `u${c}`)].map((c) => `  ${c} int`).join('\n');
    const body = composite
      ? `  id int\n${columns}\n  indexes {\n    (id, id2) [pk]\n  }`
      : `  id int [pk]\n${columns}`;
    const broken = t.name !== 'addr' && random() < 0.05;
    const file = write(tableRel(t.folder, t.name), broken
      ? `Table ${t.schema}.${t.name} {\n  id int [pk\n`
      : `Table ${t.schema}.${t.name}${alias ? ` as ${alias}` : ''} {\n${body}\n}\n`);
    filesOf.set(t.name, [...(filesOf.get(t.name) ?? []), file]);
  }

  // How a Ref end is written: qualified by the table's schema (as ERD Studio writes), now and then bare,
  // or by the table's alias. A bare `addr` is ambiguous (two schema folders): the attach decides, or
  // gives up and the whole library is attached, which must give the same lists.
  const spell = (t: { name: string; schema: string }): string => {
    const r = random();
    if (r < 0.12) return t.name;
    return `${t.schema}.${t.name}`;
  };
  const files = new Map<string, { lines: string[]; uses: Set<string> }>(FOLDERS.map((f) => [f, { lines: [], uses: new Set() }]));
  const add = (folder: string, line: string, ends: ReadonlyArray<{ name: string; folder: string; schema: string }>): void => {
    const file = files.get(folder)!;
    file.lines.push(line);
    const [layer] = folder.split('/');
    for (const t of ends) {
      const [tLayer] = t.folder.split('/');
      const rel = path.posix.relative(`${layer}/relationships`, tableRel(t.folder, t.name));
      if (tLayer !== undefined) file.uses.add(`use { table ${t.schema}.${t.name} } from '${rel}'`);
    }
  };
  for (let r = 0; r < 60; r++) {
    const owner = pick(tables);
    const target = pick(tables);
    const folder = random() < 0.3 ? pick(FOLDERS) : owner.folder;
    const col = pick(['c0', 'c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7']);
    const one = pick(['u0', 'u1', 'u2', 'u3', 'u4', 'u5', 'u6', 'u7']);
    const o = spell(owner);
    const t = spell(target);
    const label = random() < 0.15 ? ` "r${r}"` : '';
    const kind = random();
    let line: string;
    if (kind < 0.1) line = `Ref${label}: ${o}.(c0, c1) > ${t}.(id, id2)`;
    else if (kind < 0.18) line = `Ref${label}: ${o}.${one} - ${t}.id`;
    else if (kind < 0.24) line = `Ref${label}: ${t}.id - ${o}.${one}`;
    else if (kind < 0.3) line = `Ref${label}: ${t}.id ?- ${o}.${one}`;
    else if (kind < 0.36) line = `Ref${label}: ${o}.${one} -? ${t}.id`;
    else if (kind < 0.44) line = `Ref${label}: ${t}.id < ${o}.${col}`;
    else if (kind < 0.5) line = `Ref${label}: ${o}.${col} <> ${t}.${col}`;
    else line = `Ref${label}: ${o}.${col} >? ${t}.id`;
    if (random() < 0.08) line = `// erd-studio pending: ${line}`;
    add(folder, line, [owner, target]);
    // Stored twice now and then: the same line, the same link written the other way round, or the
    // link owned by the other table (its columns reversed), in any file.
    const twice = random();
    if (twice < 0.06) add(pick(FOLDERS), line, [owner, target]);
    else if (twice < 0.12) add(pick(FOLDERS), `Ref: ${t}.id < ${o}.${col}`, [owner, target]);
    else if (twice < 0.2) add(pick(FOLDERS), `Ref: ${t}.id > ${o}.${col}`, [owner, target]);
    else if (twice < 0.24) add(pick(FOLDERS), `Ref: ${t}.id -? ${o}.${col}`, [owner, target]);
    else if (twice < 0.27) add(pick(FOLDERS), `Ref: ${o}.${col} - ${t}.id`, [owner, target]);
  }
  // Ends spelled by a DBML alias (now and then in a file of their own, which names the table only by its
  // alias), a Ref to a table that does not exist.
  if (aliases.length > 0 && random() < 0.5) add('gold/gold', `Ref: ${pick(aliases)}.c0 > ${spell(pick(tables))}.id`, []);
  if (aliases.length > 0 && random() < 0.5) write('gold/relationships/aliased.dbml', `${HEADER}Ref: ${pick(aliases)}.c1 > ${spell(pick(tables))}.id\n`);
  if (random() < 0.5) add('silver/silver', `Ref: ${spell(pick(tables))}.c2 > ghost.id`, []);
  for (const [folder, { lines, uses }] of files) {
    if (lines.length === 0) continue;
    const [layer, schema] = folder.split('/');
    write(`${layer}/relationships/${schema}.dbml`, `${HEADER}${[...uses].sort().join('\n')}\n\n${lines.join('\n')}\n`);
  }
  // A relationships file that does not read, naming some tables.
  if (random() < 0.4) write(`silver/relationships/broken.dbml`, `${HEADER}Ref: ${spell(pick(tables))}.c0 > ${spell(pick(tables))}.id\nRef: oops >\n`);
  return { root, names: [...new Set([...tables.map((t) => t.name), ...aliases, 'ghost', 'nope'])], filesOf };
}

interface Seen {
  relationships: Record<string, unknown>;
  holders: Record<string, unknown>;
}

/** Each member's relationships (by name, and by each file of its name) and where each is stored. */
function seen(library: TableLibraryService, lib: Library, members: readonly string[]): Seen {
  const relationships: Record<string, unknown> = {};
  const holders: Record<string, unknown> = {};
  for (const m of members) {
    const byName = library.getTable(m);
    relationships[m] = byName?.relationships ?? null;
    for (const rel of byName?.relationships ?? []) {
      holders[`${m} ${rel.fromColumn}>${rel.toModel}.${rel.toColumn}`] = library.relationshipHolders(m, rel);
    }
    for (const file of lib.filesOf.get(m) ?? []) relationships[`${m}@${path.basename(path.dirname(file))}`] = library.getTableAt(file, m)?.relationships ?? null;
  }
  return { relationships, holders };
}

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('a diagram\'s scoped attach equals the whole library\'s, for its members', () => {
  it('on generated libraries, for many member sets', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 2 ** 31 - 1 }),
      fc.array(fc.array(fc.nat(), { minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 6 }),
      (seed, picks) => {
        const lib = writeLibrary(seed);
        roots.push(lib.root);
        for (const pick of picks) {
          const members = [...new Set(pick.map((i) => lib.names[i % lib.names.length]))];
          const scopedService = new TableLibraryService(lib.root, '.erd-studio');
          const scoped = scopedService.readingTables(members, () => seen(scopedService, lib, members));
          const whole = seen(new TableLibraryService(lib.root, '.erd-studio'), lib, members);
          expect(scoped, `seed ${seed}, members ${members.join(',')}`).toEqual(whole);
        }
      },
    ), params(runs(25)));
  }, 120_000);
});

describe('refsMembersMayOwn: the rule, Ref by Ref', () => {
  const ref = (from: string, fc0: string, to: string, tc: string, extra: Record<string, unknown> = {}) => ({
    owner: from, target: to, start: 0, fullEnd: 0, line: 1,
    relationships: [{ fromModel: from, fromColumn: fc0, toModel: to, toColumn: tc, cardinality: 'many-to-one' as const }],
    ...extra,
  });
  const touching = new Set(['m', 'malias']);

  it('keeps a Ref whose foreign-key end is a member (by name or alias, any case)', () => {
    const refs = [ref('M', 'x', 'o', 'id'), ref('MAlias', 'y', 'o', 'id')];
    expect(refsMembersMayOwn(refs, touching)).toEqual(refs);
  });

  it('drops a Ref another table owns into a member, unless it is the reverse copy of a member\'s own pair', () => {
    const own = ref('m', 'o_id', 'o', 'id');
    const inbound = ref('o', 'created_by', 'm', 'id');
    const reverseCopy = ref('o', 'id', 'm', 'o_id');
    expect(refsMembersMayOwn([own, inbound, reverseCopy], touching)).toEqual([own, reverseCopy]);
  });

  it('keeps a one-to-one the keys orient when either end is a member, and its reverse copies', () => {
    const keys = ref('o', 'm_id', 'm', 'id', { oneToOneDirection: 'keys' });
    const copyEitherWay = ref('o', 'm_id', 'm', 'id');
    const unrelated = ref('o', 'x', 'p', 'id', { oneToOneDirection: 'keys' });
    expect(refsMembersMayOwn([keys, copyEitherWay, unrelated], touching)).toEqual([keys, copyEitherWay]);
  });

  it('drops every Ref that names no member', () => {
    expect(refsMembersMayOwn([ref('a', 'x', 'b', 'id'), ref('b', 'y', 'a', 'id')], touching)).toEqual([]);
  });
});
