/**
 * The relationships-file prefilter (`relationshipsFileNames.ts`): a diagram
 * open parses only the files whose text may name one of its tables, so the
 * scan may answer "maybe" for a file that names none, but never "no" for a
 * file holding a Ref end spelled as one of the names (compared without case,
 * as every Ref end is). Held to the reader itself: every end
 * `readRelationshipsDbml` reads from a generated file is found by the scan,
 * under every spelling that compares equal to it.
 */

import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { readRelationshipsDbml } from '@erd-studio/core/dbml';

import { foldName, relationshipsTextNames, textMayName } from '../../src/services/relationshipsFileNames';
import { params, runs } from './generated/schemaArbitraries';

const mayName = (text: string, ...names: string[]): boolean => textMayName(relationshipsTextNames(text), names);

describe('textMayName', () => {
  const FILE = [
    '// ERD Studio relationships: Refs only.',
    "use { table gold.fct_order } from '../tables/gold/fct_order.dbml'",
    'Ref: gold.fct_order.customer_key >? silver.dim_customer.customer_key',
    'Ref: "Order Lines".order_id >? gold.fct_order.id',
    '// erd-studio pending: Ref: gold.fct_order.store_id > gold.dim_store.id',
  ].join('\n');

  it('finds a name written bare, schema-qualified, quoted with a space, or only in a pending line, in any case', () => {
    expect(mayName(FILE, 'fct_order')).toBe(true);
    expect(mayName(FILE, 'DIM_CUSTOMER')).toBe(true);
    expect(mayName(FILE, 'order lines')).toBe(true);
    expect(mayName(FILE, 'dim_store')).toBe(true);
  });

  it('rules out a file that names none of the tables, and a name that is only part of a longer one', () => {
    expect(mayName(FILE, 'dim_product', 'stg_orders')).toBe(false);
    // `order` is part of `fct_order` and `Order Lines`: a word runs to its end, so only the quoted name can match.
    expect(mayName(FILE, 'fct')).toBe(false);
    expect(mayName(FILE, 'order')).toBe(true);
  });

  it('cannot rule anything out in a file with a backslash (an escape may spell a name the text does not hold)', () => {
    expect(mayName('Ref: "a\\"b".x > c.id', 'anything')).toBe(true);
  });

  it('a name outside ASCII, and the final sigma, are compared as the reader compares them', () => {
    expect(mayName('Ref: ΚΑΤΑΣΤΗΜΑΣ.id > café.id', 'καταστημας')).toBe(true);
    expect(mayName('Ref: ΚΑΤΑΣΤΗΜΑΣ.id > café.id', 'καταστημασ')).toBe(true);
    expect(mayName('Ref: ΚΑΤΑΣΤΗΜΑΣ.id > café.id', 'CAFÉ')).toBe(true);
    // The Kelvin sign lower-cases to `k`: a file holding it is not ASCII, and is searched folded.
    expect(mayName('Ref: Kunde.id > x.id', 'kunde')).toBe(true);
    expect(mayName('Ref: x.id > y.id -- ü', 'kunde')).toBe(false);
  });

  it('names the reader reads only through a `use … as` alias are never looked up by it (the attach does not resolve them)', () => {
    // A use line's alias is not a name a Ref end resolves by; the table is named on the use line itself.
    const text = "use { table gold.dim_customer as dc } from '../tables/gold/dim_customer.dbml'\nRef: f.x > dc.id\n";
    expect(mayName(text, 'dim_customer')).toBe(true);
  });

  it('flags git conflict markers without parsing', () => {
    expect(relationshipsTextNames('Ref: a.x > b.id\n<<<<<<< HEAD\nRef: a.y > b.id\n=======\n>>>>>>> other\n').conflict).toBe(true);
    expect(relationshipsTextNames(FILE).conflict).toBe(false);
  });
});

describe('the scan never rules out a file holding a Ref end the reader reads (property)', () => {
  const plain = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,12}$/);
  const odd = fc.constantFrom('Order Lines', 'café', 'ΚΑΤΑΣΤΗΜΑΣ', 'Straße', 'Kunde', '2fa_codes', 'x', 'İstanbul', 'tab\tle', 'a.b', 'kunde ');
  const name = fc.oneof(plain, odd);
  const spelled = (n: string): string => (/^[A-Za-z0-9_]+$/.test(n) ? n : `"${n}"`);
  const end = fc.record({ qualifier: fc.option(plain, { nil: undefined }), table: name, column: plain });
  const ref = fc.record({ left: end, right: end, op: fc.constantFrom('>', '<', '-', '<>', '>?', '?-', '-?'), pending: fc.boolean() });

  it('for every end, under any spelling equal to it without case', () => {
    let ends = 0;
    fc.assert(fc.property(fc.array(ref, { minLength: 1, maxLength: 6 }), fc.array(name, { maxLength: 4 }), (refs, noise) => {
      const lines = refs.map(({ left, right, op, pending }) => {
        const side = (e: typeof left): string => `${e.qualifier !== undefined ? `${e.qualifier}.` : ''}${spelled(e.table)}.${e.column}`;
        const line = `Ref: ${side(left)} ${op} ${side(right)}`;
        return pending ? `// erd-studio pending: ${line}` : line;
      });
      const text = [`// noise: ${noise.join(' ')}`, ...lines].join('\n');
      const reading = readRelationshipsDbml(text);
      const scan = relationshipsTextNames(text);
      for (const stored of [...reading.refs, ...(reading.pending ?? [])]) {
        for (const rel of stored.relationships) {
          for (const n of [rel.fromModel, rel.toModel]) {
            ends++;
            for (const spelling of [n, n.toLowerCase(), n.toUpperCase(), foldName(n)]) {
              if (spelling.toLowerCase() !== n.toLowerCase()) continue;
              expect(textMayName(scan, [spelling]), `${JSON.stringify(spelling)} in ${JSON.stringify(text)}`).toBe(true);
            }
          }
        }
      }
    }), params(runs(200)));
    // The generator reaches the reader: most files read, with Refs of every kind.
    expect(ends).toBeGreaterThan(200);
  });
});
