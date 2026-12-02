/**
 * The library's attach memo (`TableLibraryService.libraryAttachment`) is
 * checked against the disk (its quick key: a stat of every relationships
 * file, `layers.json` and every library folder) once per index snapshot, not
 * once per call: the Relationships view's build asks for it once per table.
 * Within a snapshot, a table read anew, an invalidation, or the next
 * snapshot checks it again, so what the attach answers never changes.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { RelationshipsTreeProvider } from '../../src/providers/RelationshipsTreeProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';
import { tableHomesOf } from '../../src/services/tableHomes';

let root: string;
let semantic: string;

function write(rel: string, text: string): string {
  const file = path.join(semantic, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function rewrite(file: string, text: string): void {
  fs.writeFileSync(file, text);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(file, later, later);
}

const TABLES = 40;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erd-attach-snapshot-')));
  semantic = path.join(root, '.erd-studio');
  write('layers.json', JSON.stringify({ schemaVersion: 1, layers: [{ id: 'gold', label: 'Gold', abbreviation: 'GLD', color: '#d4a800', creatable: true, order: 0 }] }));
  write('gold/tables/gold/dim_hub.dbml', 'Table gold.dim_hub {\n  id INT [pk]\n}\n');
  const refs: string[] = [];
  for (let i = 0; i < TABLES; i++) {
    write(`gold/tables/gold/fct_${i}.dbml`, `Table gold.fct_${i} {\n  id INT [pk]\n  hub_id INT\n}\n`);
    refs.push(`Ref: gold.fct_${i}.hub_id > gold.dim_hub.id`);
  }
  write('gold/relationships/gold.dbml', `${refs.join('\n')}\n`);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** Counts the attach memo's quick-key checks (each is a stat of every relationships file and library folder). */
function countQuickKeys(library: TableLibraryService): { readonly n: number } {
  const counter = { n: 0 };
  const proto = library as unknown as { attachQuickKey: (...args: unknown[]) => string };
  const original = proto.attachQuickKey.bind(library);
  proto.attachQuickKey = (...args: unknown[]) => { counter.n++; return original(...args); };
  return counter;
}

describe('the attach memo, checked once per index snapshot', () => {
  it('reading every table in one snapshot checks the disk once, with the same tables as one check per table', () => {
    const library = new TableLibraryService(root, '.erd-studio');
    const names = ['dim_hub', ...Array.from({ length: TABLES }, (_, i) => `fct_${i}`)];
    // Outside a snapshot each read checks on its own (the reference).
    const reference = names.map((n) => library.getTable(n));
    const checks = countQuickKeys(library);
    const inOne = library.withIndexSnapshot(() => names.map((n) => library.getTable(n)));
    expect(checks.n).toBe(1);
    expect(inOne).toEqual(reference);
    expect(inOne.filter((t) => (t?.relationships?.length ?? 0) > 0)).toHaveLength(TABLES);
    // A new snapshot checks again.
    library.withIndexSnapshot(() => library.getTable('fct_0'));
    expect(checks.n).toBe(2);
  });

  it('within one snapshot: a relationships file changed and invalidated, or a table read anew, is attached again at once', () => {
    const library = new TableLibraryService(root, '.erd-studio');
    library.withIndexSnapshot(() => {
      expect(library.getTable('fct_0')?.relationships).toHaveLength(1);
      // A Ref removed from the relationships file, and the watcher's invalidation, mid-snapshot.
      const refs = Array.from({ length: TABLES }, (_, i) => `Ref: gold.fct_${i}.hub_id > gold.dim_hub.id`).slice(1);
      rewrite(path.join(semantic, 'gold/relationships/gold.dbml'), `${refs.join('\n')}\n`);
      library.invalidateRelationships(path.join(semantic, 'gold/relationships/gold.dbml'));
      expect(library.getTable('fct_0')?.relationships ?? []).toHaveLength(0);

      // The hub's key column renamed: read anew (the generation moves), the attach is worked out again.
      rewrite(path.join(semantic, 'gold/tables/gold/dim_hub.dbml'), 'Table gold.dim_hub {\n  hub_key INT [pk]\n}\n');
      library.invalidateIndex();
      expect(library.getTable('dim_hub')?.columns.map((c) => c.name)).toEqual(['hub_key']);
      const after = library.libraryAttachment();
      expect(after?.byOwner.get('fct_1')).toHaveLength(1);
    });
  });

  it('a relationships file changed with no invalidation is seen by the next snapshot', () => {
    const library = new TableLibraryService(root, '.erd-studio');
    expect(library.withIndexSnapshot(() => library.getTable('fct_0')?.relationships)).toHaveLength(1);
    const refs = Array.from({ length: TABLES }, (_, i) => `Ref: gold.fct_${i}.hub_id > gold.dim_hub.id`).slice(1);
    rewrite(path.join(semantic, 'gold/relationships/gold.dbml'), `${refs.join('\n')}\n`);
    expect(library.withIndexSnapshot(() => library.getTable('fct_0')?.relationships ?? [])).toHaveLength(0);
  });

  it('the Relationships view\'s build checks it once per slice, not once per table, and lists the same', async () => {
    const layerService = new LayerService(root, '.erd-studio');
    const subjectAreaService = new SubjectAreaService(layerService);
    const library = new TableLibraryService(root, '.erd-studio');
    subjectAreaService.setTableLibraryService(library);
    const tree = new RelationshipsTreeProvider(library, subjectAreaService, root, '.erd-studio', undefined,
      () => tableHomesOf(library.listTableFiles()), () => layerService.getAllLayers(), (rel) => library.relationshipLocation(rel));
    // Warm: the first build reads everything.
    await tree.getChildren();
    const first = tree.lastOverview();
    const checks = countQuickKeys(library);
    tree.refresh();
    // Force a rebuild with every file unchanged (a stat of each says so, so make the signature miss).
    (tree as unknown as { data: { signature: string } }).data.signature = 'moved';
    await tree.getChildren();
    expect(tree.builds).toBe(2);
    // The build's attach turn and one check per slice of tables (a few here), never one per table (41).
    expect(checks.n).toBeLessThanOrEqual(3);
    expect(tree.lastOverview()).toEqual(first);
  });
});
