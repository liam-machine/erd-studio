/**
 * The Relationships view keeps its overview until the files it was read
 * from change, and a listing that only changes how the rows look (a filter
 * keystroke, the grouping, the row details) reads nothing. Those two must
 * never combine into a view that shows old relationships: once the watcher
 * says the files may have changed (`refresh()`), the next listing checks
 * them, whatever asked for it — even a filter keystroke that came first.
 *
 * Real services over a DBML project on disk.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { RelationshipsTreeProvider } from '../../src/providers/RelationshipsTreeProvider';
import { SubjectAreaService } from '../../src/services/domainService';
import { LayerService } from '../../src/services/layerService';
import { TableLibraryService } from '../../src/services/logicalModelService';

let root: string;
let semantic: string;
let relationshipsFile: string;

function write(rel: string, text: string): string {
  const file = path.join(semantic, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** Rewrite a file with a later mtime (a pull or an assistant's edit), as the watcher would then report. */
function rewrite(file: string, text: string): void {
  fs.writeFileSync(file, text);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(file, later, later);
}

const ONE_REF = 'Ref: gold.fct_a.d1 > gold.dim_a1.id\n';
const TWO_REFS = `${ONE_REF}Ref: gold.fct_a.d2 > gold.dim_a2.id\n`;

function setUp() {
  const layerService = new LayerService(root, '.erd-studio');
  const subjectAreaService = new SubjectAreaService(layerService);
  const library = new TableLibraryService(root, '.erd-studio');
  subjectAreaService.setTableLibraryService(library);
  const provider = new RelationshipsTreeProvider(
    library, subjectAreaService, root, '.erd-studio', undefined, undefined, () => [],
    (rel) => library.relationshipLocation(rel),
  );
  return { provider, library };
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erd-rel-stale-')));
  semantic = path.join(root, '.erd-studio');
  write('layers.json', JSON.stringify({ schemaVersion: 1, layers: [{ id: 'gold', label: 'Gold', abbreviation: 'GLD', color: '#d4a800', creatable: true, order: 0 }] }));
  write('gold/tables/gold/fct_a.dbml', 'Table gold.fct_a {\n  id INT [pk]\n  d1 INT\n  d2 INT\n}\n');
  write('gold/tables/gold/dim_a1.dbml', 'Table gold.dim_a1 {\n  id INT [pk]\n}\n');
  write('gold/tables/gold/dim_a2.dbml', 'Table gold.dim_a2 {\n  id INT [pk]\n}\n');
  relationshipsFile = write('gold/relationships/gold.dbml', ONE_REF);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('the Relationships view never keeps an overview the files have moved past', () => {
  it('a filter keystroke between the watcher\'s refresh and the listing still checks the files', async () => {
    const { provider } = setUp();
    await provider.getChildren();
    expect(provider.lastOverview()!.entries).toHaveLength(1);

    // The relationships file gains a Ref; the watcher refreshes; the user types before the view lists.
    rewrite(relationshipsFile, TWO_REFS);
    provider.refresh();
    provider.setFilter('fct_a');
    await provider.getChildren();
    expect(provider.lastOverview()!.entries).toHaveLength(2);
    expect(provider.builds).toBe(2);

    // And every later relist keeps it: no build, the same two.
    provider.setFilter('');
    await provider.getChildren();
    provider.setGrouping('file');
    await provider.getChildren();
    expect(provider.lastOverview()!.entries).toHaveLength(2);
    expect(provider.builds).toBe(2);
  });

  it('a refresh that lands while the build runs is checked again by the next listing', async () => {
    const { provider } = setUp();
    // The build reads the files over many turns: the file changes, and the watcher refreshes, meanwhile.
    const listing = provider.getChildren();
    rewrite(relationshipsFile, TWO_REFS);
    provider.refresh();
    await listing;
    provider.setRowDetails('full');
    await provider.getChildren();
    expect(provider.lastOverview()!.entries).toHaveLength(2);
  });

  it('a build that fails leaves the next listing to check the files again', async () => {
    const { provider, library } = setUp();
    await provider.getChildren();
    rewrite(relationshipsFile, TWO_REFS);
    provider.refresh();
    const real = library.listRelationshipsFiles.bind(library);
    let fail = true;
    library.listRelationshipsFiles = () => { if (fail) { fail = false; throw new Error('disk went away'); } return real(); };
    await expect(provider.getChildren()).rejects.toThrow('disk went away');
    provider.setFilter('fct_a');
    await provider.getChildren();
    expect(provider.lastOverview()!.entries).toHaveLength(2);
  });

  it('a listing for how the rows look, with nothing changed, checks nothing and builds nothing', async () => {
    const { provider, library } = setUp();
    await provider.getChildren();
    const signature = library.filesSignature.bind(library);
    let checks = 0;
    library.filesSignature = (members) => { checks++; return signature(members); };
    provider.setFilter('fct_a');
    await provider.getChildren();
    provider.setGrouping('file');
    await provider.getChildren();
    expect(checks).toBe(0);
    expect(provider.builds).toBe(1);
  });
});
