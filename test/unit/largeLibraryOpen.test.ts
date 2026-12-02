/**
 * Opening a small diagram costs what the diagram needs, not what the library
 * holds: on a project with one big layer (2,100 tables, some 400 columns
 * wide, one relationships file of 31,000 Refs, hub tables thousands of
 * other tables point at) beside an unrelated small layer:
 *
 * - the small layer's diagram reads no table file of the big layer and
 *   parses no relationships file that names none of its tables, through
 *   the first paint and the work after it (canvas context, "not shown"
 *   notes);
 * - a diagram showing a hub reads its members and the tables its members'
 *   own Refs point at, never the thousands of tables that point at the hub;
 * - a relationships file changing drops only that file's reading, so a
 *   redraw of the open canvases parses no unchanged file.
 *
 * Counts, which do not flake. The time budgets are in
 * `largeLibraryOpen.budget.test.ts` (a timing file).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as DbmlParse from '@dbml/parse';

import * as vscode from 'vscode';
import { _resetMockWorkspace } from '../__mocks__/vscode';
import { SemanticFileDecorationProvider, cachedRelationshipsCount } from '../../src/providers/SemanticFileDecorationProvider';
import { LayerService } from '../../src/services/layerService';
import {
  BIG,
  BIG_DIAGRAM_MEMBERS,
  HUBS,
  SMALL,
  SMALL_TABLES,
  buildLargeLibraryProvider,
  openCanvas,
  relationshipsFilesParsed,
  tableFilesRead,
  writeLargeLibrary,
  type LargeLibrary,
} from './largeLibraryOpenFixture';

let lib: LargeLibrary;

beforeAll(() => {
  lib = writeLargeLibrary();
}, 120_000);

afterAll(() => {
  fs.rmSync(lib.root, { recursive: true, force: true });
});

beforeEach(() => {
  _resetMockWorkspace();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every text the DBML parser is handed while `fn` runs (each parse, whoever asked for it). */
async function parsedTexts<T>(fn: () => Promise<T>): Promise<{ result: T; texts: string[] }> {
  const proto = (DbmlParse as unknown as { MemoryProjectLayout: { prototype: { setSource(fp: unknown, text: string): unknown } } }).MemoryProjectLayout.prototype;
  const original = proto.setSource;
  const texts: string[] = [];
  proto.setSource = function setSource(this: unknown, fp: unknown, text: string) {
    texts.push(text);
    return original.call(this, fp, text);
  };
  try {
    return { result: await fn(), texts };
  } finally {
    proto.setSource = original;
  }
}

const bigText = (): string => fs.readFileSync(lib.bigRelationshipsFile, 'utf-8');

describe('the generated library has the shape that made opens slow', () => {
  it('2,000+ tables, some very wide; one relationships file of 30,000+ Refs; hubs with in-degree in the thousands', () => {
    expect(lib.tables.length).toBeGreaterThanOrEqual(2000);
    expect(lib.refCount).toBeGreaterThanOrEqual(30_000);
    for (const hub of HUBS) expect(lib.hubInDegree.get(hub)).toBeGreaterThanOrEqual(2000);
    expect(lib.hubInDegree.get('app_user')).toBeGreaterThanOrEqual(6000);
    const wide = fs.readFileSync(path.join(lib.semantic, BIG, 'tables', BIG, 'tbl_0094.dbml'), 'utf-8');
    expect(wide.split('\n').length).toBeGreaterThan(400);
  });
});

describe('opening the unrelated small diagram', () => {
  it('reads no table file of the big layer and parses no relationships file that names none of its tables, first paint and after', async () => {
    const { provider, library } = buildLargeLibraryProvider(lib.root);
    const big = bigText();
    const { result: canvas, texts } = await parsedTexts(() => openCanvas(provider, lib.smallDiagram));

    const loaded = canvas.posted.find((m) => m.type === 'domainLoaded')!.payload as { models: Array<{ name: string }>; relationships: unknown[] };
    expect(loaded.models.map((m) => m.name).sort()).toEqual([...SMALL_TABLES].sort());
    expect(loaded.relationships).toHaveLength(3);

    expect(tableFilesRead(library, lib.semantic).filter((f) => f.startsWith(`${BIG}/`))).toEqual([]);
    expect(tableFilesRead(library, lib.semantic)).toEqual(SMALL_TABLES.map((t) => `${SMALL}/tables/${SMALL}/${t}.dbml`).sort());
    expect(relationshipsFilesParsed(library, lib.semantic)).toEqual([`${SMALL}/relationships/${SMALL}.dbml`]);
    expect(texts.filter((t) => t === big)).toHaveLength(0);
    expect(texts.some((t) => t.includes(`Table ${BIG}.`))).toBe(false);
  });

  it('a second open of it parses nothing at all', async () => {
    const { provider } = buildLargeLibraryProvider(lib.root);
    await openCanvas(provider, lib.smallDiagram);
    const { texts } = await parsedTexts(() => openCanvas(provider, lib.smallDiagram));
    expect(texts.filter((t) => !t.startsWith('use ') && !t.includes('Project orders'))).toEqual([]);
  });
});

describe('opening a diagram that shows a hub table', () => {
  it('reads its members and the tables its members\' own Refs point at, never the tables that point at the hub', async () => {
    const { provider, library } = buildLargeLibraryProvider(lib.root);
    const canvas = await openCanvas(provider, lib.bigDiagram);
    const expected = new Set<string>(BIG_DIAGRAM_MEMBERS);
    for (const member of BIG_DIAGRAM_MEMBERS) for (const target of lib.targetsOf.get(member) ?? []) expected.add(target);
    const read = tableFilesRead(library, lib.semantic);
    expect(read).toEqual([...expected].map((t) => `${BIG}/tables/${BIG}/${t}.dbml`).sort());
    // 6,300 Refs point at app_user; reading their owners would be most of the library.
    expect(read.length).toBeLessThan(60);
    expect(relationshipsFilesParsed(library, lib.semantic)).toEqual([`${BIG}/relationships/${BIG}.dbml`]);

    // The hub's own relationships are all there, as the whole library gives them (scopedAttachEquality.test.ts holds the rule).
    const loaded = canvas.posted.find((m) => m.type === 'domainLoaded')!.payload as { models: Array<{ name: string }> };
    expect(loaded.models.map((m) => m.name).sort()).toEqual([...BIG_DIAGRAM_MEMBERS].sort());
    const whole = buildLargeLibraryProvider(lib.root).library;
    for (const member of BIG_DIAGRAM_MEMBERS) {
      const scoped = library.readingTables([...BIG_DIAGRAM_MEMBERS], () => library.getTable(member)?.relationships);
      expect(scoped, member).toEqual(whole.getTable(member)?.relationships);
    }
  });

  it('the canvas context still lists every relationship of a member to a table off the diagram, inbound ones included', async () => {
    const { provider } = buildLargeLibraryProvider(lib.root);
    const canvas = await openCanvas(provider, lib.bigDiagram);
    const context = canvas.posted.find((m) => m.type === 'canvasContext')!.payload as { offDiagram: Record<string, Array<{ direction: string }>> };
    // Every big-layer table but the members points at app_user three times.
    const inbound = context.offDiagram.app_user.filter((r) => r.direction === 'in');
    expect(inbound.length).toBe((lib.hubInDegree.get('app_user') ?? 0) - 3 * BIG_DIAGRAM_MEMBERS.length);
  });
});

describe('a relationships file changing', () => {
  it('drops only that file\'s reading: redrawing the open canvases parses no unchanged file', async () => {
    const { provider, library } = buildLargeLibraryProvider(lib.root);
    await openCanvas(provider, lib.bigDiagram);
    await openCanvas(provider, lib.smallDiagram);
    expect(relationshipsFilesParsed(library, lib.semantic)).toHaveLength(2);

    // The small layer's file changes outside ERD Studio (the watcher's one-file event).
    const original = fs.readFileSync(lib.smallRelationshipsFile, 'utf-8');
    try {
      fs.writeFileSync(lib.smallRelationshipsFile, `${original}// a comment\n`);
      const later = new Date(Date.now() + 5_000);
      fs.utimesSync(lib.smallRelationshipsFile, later, later);
      // What the relationships watcher's handler does with its one-file event (extension.ts).
      library.invalidateRelationships(lib.smallRelationshipsFile);
      expect(relationshipsFilesParsed(library, lib.semantic)).toEqual([`${BIG}/relationships/${BIG}.dbml`]);

      const big = bigText();
      const { texts } = await parsedTexts(() => provider.refreshAllOpenSubjectAreas());
      expect(texts.filter((t) => t === big)).toHaveLength(0);
      expect(texts.filter((t) => t.startsWith('// ERD Studio relationships') && t.includes(`${SMALL}.shop_order`))).toHaveLength(1);
    } finally {
      fs.writeFileSync(lib.smallRelationshipsFile, original);
    }
  });

  it('a relationships file created or deleted is seen (the listing is checked again)', () => {
    const { library } = buildLargeLibraryProvider(lib.root);
    const extra = path.join(lib.semantic, SMALL, 'relationships', 'extra.dbml');
    library.readingTables(['shop_order'], () => library.getTable('shop_order'));
    try {
      fs.writeFileSync(extra, `// ERD Studio relationships: Refs only.\nuse { table ${SMALL}.shop_product } from '../tables/${SMALL}/shop_product.dbml'\nuse { table ${SMALL}.shop_customer } from '../tables/${SMALL}/shop_customer.dbml'\n\nRef: ${SMALL}.shop_product.customer_id >? ${SMALL}.shop_customer.id\n`);
      library.invalidateRelationships(extra);
      expect(library.readingTables(['shop_product'], () => library.getTable('shop_product'))?.relationships).toHaveLength(1);
      fs.rmSync(extra);
      library.invalidateRelationships(extra);
      expect(library.readingTables(['shop_product'], () => library.getTable('shop_product'))?.relationships).toBeUndefined();
    } finally {
      fs.rmSync(extra, { force: true });
    }
  });
});

describe('the Explorer\'s relationships counts (the file decorations)', () => {
  it('opening a diagram parses no relationships file on the decoration\'s account; a count shows once something has read its file', async () => {
    const { provider, library } = buildLargeLibraryProvider(lib.root);
    // Wired as extension.ts wires it.
    const decorations = new SemanticFileDecorationProvider(new LayerService(lib.root, '.erd-studio'), '.erd-studio', {
      listTableFiles: () => library.listTableFiles(),
      listDiagrams: () => [],
      diagramMembers: () => null,
      listRelationshipsFiles: () => library.listRelationshipsFiles(),
      relationshipsCount: cachedRelationshipsCount(library),
    }, { semanticRoot: lib.semantic });
    library.onRelationshipsRead = () => decorations.refreshFacts();
    const tooltip = (file: string): string => String(decorations.provideFileDecoration(vscode.Uri.file(file))?.tooltip);
    const factsIn = (): Promise<void> => new Promise((resolve) => decorations.onDidChangeFileDecorations(() => resolve()));
    try {
      const big = bigText();
      const { texts } = await parsedTexts(async () => {
        // The Explorer asks for a decoration as the window opens: the counts are read in the background.
        const first = factsIn();
        tooltip(lib.bigRelationshipsFile);
        await first;
        await openCanvas(provider, lib.smallDiagram);
        await new Promise((resolve) => setTimeout(resolve, 400));
      });
      expect(texts.filter((t) => t === big)).toHaveLength(0);
      expect(tooltip(lib.bigRelationshipsFile)).toBe('Relationships of the CRM layer');
      expect(tooltip(lib.smallRelationshipsFile)).toBe('Relationships of the Shop layer (3)');

      // A diagram that needs the big file reads it: its count follows, from that reading.
      const counted = factsIn();
      await openCanvas(provider, lib.bigDiagram);
      await counted;
      expect(tooltip(lib.bigRelationshipsFile)).toBe(`Relationships of the CRM layer (${lib.refCount})`);
    } finally {
      decorations.dispose();
    }
  });
});
