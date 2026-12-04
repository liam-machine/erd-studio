/**
 * `src/services/dbmlWriters.ts`: core's DBML splicers with the formatter
 * where it keeps a file's layout, the only way the host writes a `.dbml`.
 * Holds the boundary (no other host module imports a writer from core), the
 * no-op rule, canonical in / canonical out with a hand-laid file spliced
 * only (#275), the 1.9.x layout reading, and the logged fallback when the
 * formatter declines.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as dbmlParse from '@dbml/parse';
import * as fs from 'fs';
import * as path from 'path';
import { editTableDbml as spliceTable, formatDbml, parseTableDbml } from '@erd-studio/core/dbml';

import {
  editDiagramLayoutDbml,
  canonicalDbml,
  editSubjectAreaDbml,
  editTableDbml,
  formatWrittenDbml,
  renderNewSubjectAreaDbml,
  renderNewTableDbml,
} from '../../src/services/dbmlWriters';
import { clearLogBuffer, recentLogLines } from '../../src/services/logger';
import type { SemanticTable } from '../../src/types/semantic';

const SRC = path.resolve(__dirname, '../../src');
const WRITERS = ['renderNewTableDbml', 'editTableDbml', 'editRelationshipsDbml', 'renderNewSubjectAreaDbml', 'editSubjectAreaDbml'];

/** Every .ts file under `dir`. */
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sources(p) : e.name.endsWith('.ts') ? [p] : [];
  });
}

/** A table file exactly as ERD Studio 1.9.3 wrote it: settings in the old order, the Note last, nothing aligned. */
const V193_TABLE = `Table fct_order [schema: 'gold', role: 'transaction-fact'] {
  order_line_id BIGINT [pk, note: 'Line id from the shop', natural_key: 'true']
  customer_key INT [note: 'FK to dim_customer', foreign_key: 'true']
  amount "DECIMAL(18,2)" [note: 'Line total', additive_type: 'additive']
  Note: 'Order lines'
}
`;

beforeEach(() => clearLogBuffer());

describe('the boundary', () => {
  it('no host module but dbmlWriters.ts imports a DBML writer from core, so every write follows its layout rule', () => {
    const offenders: string[] = [];
    for (const file of sources(SRC)) {
      if (path.basename(file) === 'dbmlWriters.ts') continue;
      const text = fs.readFileSync(file, 'utf-8');
      for (const m of text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'@erd-studio\/core\/dbml'/g)) {
        const names = m[1].split(',').map((n) => n.trim().split(/\s+as\s+/)[0]).filter(Boolean);
        for (const n of names) if (WRITERS.includes(n)) offenders.push(`${path.relative(SRC, file)}: ${n}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('formatWrittenDbml', () => {
  it('formats; text it cannot format is written as it is, and the reason logged at info', () => {
    expect(formatWrittenDbml('Table t {\n    id int  [pk]\n}\n', 'tables/t.dbml')).toBe('Table t {\n  id int [pk]\n}\n');
    const broken = 'Table t {\n  id int [pk\n}\n';
    expect(formatWrittenDbml(broken, 'tables/t.dbml')).toBe(broken);
    expect(recentLogLines().some((l) => /\[info\] \[dbml\] tables\/t\.dbml was written without formatting: \d+ syntax errors? \(first: line \d+: /.test(l))).toBe(true);
  });
});

describe('canonicalDbml', () => {
  it('formats without logging, and is undefined for text the formatter declines (a read, not a write)', () => {
    expect(canonicalDbml('Table t {\n    id int  [pk]\n}\n')).toBe('Table t {\n  id int [pk]\n}\n');
    expect(canonicalDbml('Table t {\n  id int [pk\n}\n')).toBeUndefined();
    expect(recentLogLines()).toEqual([]);
  });
});

describe('the writers', () => {
  it('a new table: Note first, aligned, settings in the canonical order with the note last, a fixed point of the formatter', () => {
    const table: SemanticTable = {
      name: 'fct_order',
      schema: 'gold',
      description: 'Order lines',
      columns: [
        { name: 'order_line_id', dataType: 'BIGINT', description: 'Line id', isPrimaryKey: true, isNaturalKey: true },
        { name: 'amount', dataType: 'DECIMAL(18,2)', description: 'Line total', additiveType: 'additive' },
      ],
    };
    const text = renderNewTableDbml(table);
    expect(text).toBe(
      'Table gold.fct_order {\n' +
      "  Note: 'Order lines'\n" +
      '\n' +
      "  order_line_id BIGINT          [pk, natural_key: 'true', note: 'Line id']\n" +
      "  amount        \"DECIMAL(18,2)\" [additive_type: 'additive', note: 'Line total']\n" +
      '}\n',
    );
    expect(formatDbml(text)).toMatchObject({ changed: false });
  });

  it('a column whose settings pass 100 characters gets them one per line', () => {
    const long = 'x'.repeat(90);
    const text = renderNewTableDbml({ name: 't', schema: 'main', columns: [{ name: 'id', dataType: 'int', description: long, isPrimaryKey: true }] });
    expect(text).toBe(`Table main.t {\n  id int [\n    pk,\n    note: '${long}'\n  ]\n}\n`);
  });

  it('a 1.9.3 table file still reads (its [schema:] setting is not the schema), the same table as the new layout writes in its folder', () => {
    const old = parseTableDbml(V193_TABLE, 'fct_order', { schemaFolder: 'gold' });
    expect(old.ok).toBe(true);
    if (!old.ok) return;
    expect(old.table.schema).toBe('gold');
    const fresh = parseTableDbml(renderNewTableDbml(old.table), 'fct_order', { schemaFolder: 'gold' });
    expect(fresh.ok && fresh.table).toEqual(old.table);
  });

  it('an edit that changes nothing returns a 1.9.3 file byte for byte (no reformat on a no-op)', () => {
    const reading = parseTableDbml(V193_TABLE, 'fct_order');
    if (!reading.ok) throw new Error('no read');
    expect(editTableDbml(V193_TABLE, reading.table)).toBe(V193_TABLE);
  });

  it('the first real edit of a 1.9.3 file changes only the line it edits: a hand-laid layout survives (#275)', () => {
    const reading = parseTableDbml(V193_TABLE, 'fct_order');
    if (!reading.ok) throw new Error('no read');
    const desired = structuredClone(reading.table);
    desired.columns![1].description = 'Who ordered';
    const out = editTableDbml(V193_TABLE, desired);
    expect(out).toBe(V193_TABLE.replace("note: 'FK to dim_customer'", "note: 'Who ordered'"));
    const back = parseTableDbml(out, 'fct_order');
    expect(back.ok && back.table).toEqual(desired);
    // A second identical edit is a no-op.
    expect(editTableDbml(out, desired)).toBe(out);
  });

  describe('an edit of a file in the canonical layout changes only the lines it writes (#275)', () => {
    const table: SemanticTable = {
      name: 'fct_order', schema: 'gold', description: '',
      columns: [{ name: 'id', dataType: 'INT', description: '', isPrimaryKey: true }, { name: 'amount', dataType: 'DECIMAL', description: '' }],
    };
    const text = renderNewTableDbml(table);

    it('a new line that fits the group\'s widths lines up with it', () => {
      expect(text).toBe('Table gold.fct_order {\n  id     INT [pk]\n  amount DECIMAL\n}\n');
      const desired = structuredClone(table);
      desired.columns!.push({ name: 'qty', dataType: 'INT', description: '' });
      const out = editTableDbml(text, desired);
      expect(out).toBe('Table gold.fct_order {\n  id     INT [pk]\n  amount DECIMAL\n  qty    INT\n}\n');
      expect(formatDbml(out).changed).toBe(false);
    });

    it('a new line longer than the group goes in with single spaces: the lines it did not write keep their padding', () => {
      const desired = structuredClone(table);
      desired.columns!.push({ name: 'customer_key', dataType: 'INT', description: '' });
      const out = editTableDbml(text, desired);
      expect(out).toBe('Table gold.fct_order {\n  id     INT [pk]\n  amount DECIMAL\n  customer_key INT\n}\n');
    });
  });

  it('a drop in a canonical file with sample rows is the pure splice, byte for byte: the rows already have the canonical layout (D37)', () => {
    const text = "Table gold.fct_order {\n  id     INT [pk]\n  amount DECIMAL\n  status VARCHAR\n\n  records (id, amount, status) {\n    1, 1.5, 'new'\n    2, 2.5, 'paid'\n  }\n}\n";
    expect(formatDbml(text)).toMatchObject({ changed: false });
    const reading = parseTableDbml(text, 'fct_order');
    if (!reading.ok) throw new Error('no read');
    const desired = structuredClone(reading.table);
    desired.columns!.splice(1, 1);
    const out = editTableDbml(text, desired);
    expect(out).toBe(spliceTable(text, desired));
    expect(out).toBe("Table gold.fct_order {\n  id     INT [pk]\n  status VARCHAR\n\n  records (id, status) {\n    1, 'new'\n    2, 'paid'\n  }\n}\n");
    // The last listed column's drop cuts the block, and no blank line is left before the brace.
    const last = structuredClone(reading.table);
    last.columns = [];
    expect(editTableDbml(text, last)).toBe(spliceTable(text, last));
    expect(editTableDbml(text, last)).not.toMatch(/\n\n\}/);
  });

  it('an edit of the text the last edit wrote is not checked for its layout again, and writes what a first edit of it writes (#397)', async () => {
    const table: SemanticTable = {
      name: 'fct_order', schema: 'gold', description: '',
      columns: [{ name: 'id', dataType: 'INT', description: '', isPrimaryKey: true }, { name: 'amount', dataType: 'DECIMAL', description: '' }],
    };
    // The texts the layout check (`isCanonical`) hands the parser while `work` runs.
    const parsed = (work: () => string): { out: string; texts: string[] } => {
      const proto = (dbmlParse as unknown as { MemoryProjectLayout: { prototype: { setSource(fp: unknown, text: string): unknown } } }).MemoryProjectLayout.prototype;
      const real = proto.setSource;
      const texts: string[] = [];
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 40;
      proto.setSource = function (fp: unknown, text: string) {
        if (/\bisCanonical\b/.test(new Error().stack ?? '')) texts.push(text);
        return real.call(this, fp, text);
      };
      try {
        return { out: work(), texts };
      } finally {
        proto.setSource = real;
        Error.stackTraceLimit = limit;
      }
    };
    const withColumn = (name: string): SemanticTable => ({ ...table, columns: [...table.columns!, { name, dataType: 'INT', description: '' }] });
    const first = editTableDbml(renderNewTableDbml(table), withColumn('qty'));
    expect(formatDbml(first).changed).toBe(false);
    // `first` is canonical and this module wrote it: the second edit formats only its own result.
    const second = parsed(() => editTableDbml(first, { ...withColumn('qty'), columns: [...withColumn('qty').columns!, { name: 'tax', dataType: 'INT', description: '' }] }));
    expect(second.texts.filter((t) => t === first)).toEqual([]);
    // The same bytes as an edit by a writer that never saw `first` (an empty memory).
    vi.resetModules();
    const fresh = await import('../../src/services/dbmlWriters');
    const desired = { ...withColumn('qty'), columns: [...withColumn('qty').columns!, { name: 'tax', dataType: 'INT', description: '' }] };
    const again = parsed(() => fresh.editTableDbml(first, desired));
    expect(again.texts.filter((t) => t === first)).toHaveLength(1);
    expect(second.out).toBe(again.out);
    // A text the user changed is checked as before: a hand-laid file keeps its lines.
    const hand = first.replace('  amount DECIMAL', '  amount    DECIMAL');
    expect(editTableDbml(hand, desired)).toBe(fresh.editTableDbml(hand, desired));
    expect(editTableDbml(hand, desired)).toContain('  amount    DECIMAL\n');
  });

  it('an edit of a hand-laid file re-aligns nothing it did not write (#275)', () => {
    const hand = 'Table gold.fct_order {\n  id INT [pk] // the key\n\n\n  amount    DECIMAL\n}\n';
    const reading = parseTableDbml(hand, 'fct_order');
    if (!reading.ok) throw new Error('no read');
    const desired = structuredClone(reading.table);
    desired.columns!.push({ name: 'customer_key', dataType: 'INT', description: '' });
    const out = editTableDbml(hand, desired);
    expect(out.startsWith('Table gold.fct_order {\n  id INT [pk] // the key\n\n\n  amount    DECIMAL\n')).toBe(true);
    expect(out).toContain('customer_key INT');
  });

  it('a new diagram aligns its table use lines', () => {
    const text = renderNewSubjectAreaDbml({
      filePath: 'gold/diagrams/sales.dbml',
      domain: 'sales',
      members: [
        { name: 'fct_order', reference: 'gold.fct_order', path: 'gold/tables/gold/fct_order.dbml' },
        { name: 'dim_date', reference: 'gold.dim_date', path: 'gold/tables/gold/dim_date.dbml' },
      ],
      relationshipsFiles: [],
      annotations: [],
    });
    expect(text).toContain("use { table gold.fct_order } from '../tables/gold/fct_order.dbml'\nuse { table gold.dim_date }  from '../tables/gold/dim_date.dbml'\n");
    expect(formatDbml(text).changed).toBe(false);
  });

  it('a diagram edit that changes nothing leaves an unformatted file byte for byte', () => {
    const text = "Project sales {\n    erd_schema_version: '7'\n}\nuse { table gold.fct_order } from '../tables/gold/fct_order.dbml'\nuse { table gold.dim_date } from '../tables/gold/dim_date.dbml'\n";
    const obj = { schemaVersion: 5, domain: 'sales', layer: 'gold', logical: { models: ['fct_order', 'dim_date'], relationships: [] } };
    const out = editSubjectAreaDbml(text, {
      filePath: 'gold/diagrams/sales.dbml',
      before: obj,
      after: structuredClone(obj),
      resolveTable: (name) => ({ name, reference: `gold.${name}`, path: `gold/tables/gold/${name}.dbml`, storage: 'dbml' }),
      relationshipsImportsFor: () => [],
      fileExists: () => true,
    });
    expect(out).toBe(text);
  });

  it('a layout-only edit (a drag) is NOT formatted: only erd_layout changes, the rest keeps its hand layout', () => {
    const text = "Project sales {\n    erd_schema_version: '7'\n    erd_layout: '''\n      fct_order 1 2\n    '''\n}\nuse { table gold.fct_order } from '../tables/gold/fct_order.dbml'\nuse { table gold.dim_date } from '../tables/gold/dim_date.dbml'\n";
    expect(formatDbml(text).changed).toBe(true);
    const out = editDiagramLayoutDbml(text, { filePath: 'gold/diagrams/sales.dbml', positions: { fct_order: { x: 3, y: 4 } }, annotations: [] });
    expect(out).toBe(text.replace('      fct_order 1 2\n', '      fct_order 3 4\n'));
  });
});
