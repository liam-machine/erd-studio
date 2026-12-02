/**
 * `TableLibraryService.peekTableAt`: a table read without a copy, for the
 * Relationships view's build, which only reads it. It is the same table,
 * field for field, as `getTableAt`; and nothing the view does with it writes
 * to it (every object it returns is frozen here, so a write would throw), so
 * the caches it shares stay as they were.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { RelationshipsTreeProvider, type RelationshipsNode } from '../../src/providers/RelationshipsTreeProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { tableHomesOf } from '../../src/services/tableHomes';

let root: string;
let semantic: string;

function write(rel: string, text: string): void {
  const file = path.join(semantic, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erd-peek-')));
  semantic = path.join(root, '.erd-studio');
  write('layers.json', JSON.stringify({ schemaVersion: 1, layers: [
    { id: 'silver', label: 'Silver', abbreviation: 'SLV', color: '#a0a0a0', creatable: true, order: 0 },
    { id: 'gold', label: 'Gold', abbreviation: 'GLD', color: '#d4a800', creatable: true, order: 1 },
  ] }));
  write('gold/tables/gold/dim_customer.dbml', "Table gold.dim_customer {\n  customer_sk INT [pk]\n  name VARCHAR [note: 'Who']\n}\n");
  write('gold/tables/gold/fct_order.dbml', 'Table gold.fct_order {\n  order_sk INT [pk]\n  customer_sk INT\n  store_sk INT\n  a INT\n  b INT\n}\n');
  write('gold/tables/gold/dim_pair.dbml', 'Table gold.dim_pair {\n  a INT [pk]\n  b INT [pk]\n}\n');
  // A name two schema folders share: the view names them by library reference.
  write('silver/tables/crm/account.dbml', 'Table crm.account {\n  id INT [pk]\n}\n');
  write('silver/tables/erp/account.dbml', 'Table erp.account {\n  id INT [pk]\n  customer_sk INT\n}\n');
  write('gold/relationships/gold.dbml', [
    'Ref: gold.fct_order.customer_sk > gold.dim_customer.customer_sk',
    'Ref: gold.fct_order.store_sk > gold.dim_store.store_sk',
    'Ref: gold.fct_order.(a, b) > gold.dim_pair.(a, b)',
    'Ref: erp.account.customer_sk > gold.dim_customer.customer_sk',
    '',
  ].join('\n'));
  write('logical-models/stg_customer.yml', 'name: stg_customer\ncolumns:\n  - name: customer_sk\n    dataType: INT\nrelationships:\n  - fromColumn: customer_sk\n    toModel: dim_customer\n    toColumn: customer_sk\n    cardinality: many-to-one\n');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function deepFreeze<T>(value: T, seen = new Set<unknown>()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const key of Reflect.ownKeys(value as object)) deepFreeze((value as Record<string | symbol, unknown>)[key], seen);
  return Object.freeze(value);
}

function setUp(options: { peek: boolean; freeze?: boolean }) {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const library = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(library);
  const handed: unknown[] = [];
  if (!options.peek) {
    (library as unknown as { peekTableAt?: unknown }).peekTableAt = undefined;
  } else {
    const peek = library.peekTableAt.bind(library);
    library.peekTableAt = (filePath, name) => {
      const table = peek(filePath, name);
      handed.push(table);
      return options.freeze ? deepFreeze(table) : table;
    };
  }
  const tree = new RelationshipsTreeProvider(library, subjectAreaService, root, '.erd-studio', undefined,
    () => tableHomesOf(library.listTableFiles()), () => layerService.getAllLayers(), (rel) => library.relationshipLocation(rel));
  return { tree, library, handed };
}

/** Everything the view shows and does with what it read: every row's item and tooltip, both groupings, a filter, a lookup. */
async function everything(tree: RelationshipsTreeProvider): Promise<unknown[]> {
  const out: unknown[] = [];
  const walk = async (nodes: RelationshipsNode[]): Promise<void> => {
    for (const node of nodes) {
      const item = tree.resolveTreeItem(tree.getTreeItem(node), node);
      out.push({ label: item.label, description: item.description, tooltip: typeof item.tooltip === 'string' ? item.tooltip : item.tooltip?.value, id: item.id });
      tree.getParent(node);
      await walk(await tree.getChildren(node));
    }
  };
  for (const grouping of ['table', 'file'] as const) {
    tree.setGrouping(grouping);
    for (const filter of ['', 'customer', 'is:problem']) {
      tree.setFilter(filter);
      await walk(await tree.getChildren());
    }
  }
  tree.setGrouping('table');
  tree.setFilter('');
  out.push(await tree.findTableNode('fct_order'));
  out.push(tree.lastOverview());
  return out;
}

describe('peekTableAt', () => {
  it('is getTableAt without the copy: the same table, field for field', () => {
    const library = new TableLibraryService(root, '.erd-studio');
    const entries = library.listTableFiles().filter((e) => !e.shadowedBy);
    expect(entries.length).toBe(6);
    for (const entry of entries) expect(library.peekTableAt(entry.filePath, entry.name)).toEqual(library.getTableAt(entry.filePath, entry.name));
    expect(library.peekTableAt(path.join(semantic, 'gold/tables/gold/fct_order.dbml'), 'fct_order')?.relationships).toHaveLength(4);
  });

  it('the Relationships view writes nothing it was handed (all frozen), copies no table, and shows what it showed with copies', async () => {
    const copies = setUp({ peek: false });
    const expected = await everything(copies.tree);

    const frozen = setUp({ peek: true, freeze: true });
    // The first listing reads every file (a first read keeps a copy in the cache); the rebuild counted below reads none.
    await frozen.tree.getChildren();
    (frozen.tree as unknown as { data: { signature: string } }).data.signature = 'moved';
    frozen.tree.refresh();
    let clones = 0;
    const realClone = globalThis.structuredClone;
    globalThis.structuredClone = ((v: unknown, o?: StructuredSerializeOptions) => { clones++; return realClone(v, o); }) as typeof structuredClone;
    let shown: unknown[];
    try {
      shown = await everything(frozen.tree);
    } finally {
      globalThis.structuredClone = realClone;
    }
    expect(shown).toEqual(expected);
    expect(frozen.handed.length).toBeGreaterThanOrEqual(6);
    expect(frozen.tree.builds).toBe(2);
    expect(clones).toBe(0);
    // And the caches it shared are as they were: a copying read still gives the tables as on disk.
    const fresh = new TableLibraryService(root, '.erd-studio');
    for (const entry of frozen.library.listTableFiles().filter((e) => !e.shadowedBy)) {
      expect(frozen.library.getTableAt(entry.filePath, entry.name)).toEqual(fresh.getTableAt(entry.filePath, entry.name));
    }
  });
});
