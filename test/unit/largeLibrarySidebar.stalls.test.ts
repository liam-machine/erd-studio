/**
 * The secondary guard for largeLibrarySidebar.activate.test.ts: on the same
 * 2,006-table, 30,000-Ref library, the longest stretch the event loop is held
 * while the Relationships view works its rows out and the glass sidebar lists
 * them. Asserts wall-clock time, so it runs in CI's timing job
 * (test/timingTests.ts).
 *
 * Parsing the relationships file and the library's attach over it are each one
 * call into the library (and the parser) that the view cannot cut smaller;
 * they are done first, outside what is measured, as a diagram open or the
 * view's own first listing would have done them.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import { RelationshipsTreeProvider } from '../../src/providers/RelationshipsTreeProvider';
import { GlassSidebarProvider } from '../../src/providers/glassSidebar/GlassSidebarProvider';
import type { Contributions } from '../../src/providers/glassSidebar/contributions';
import { _resetContextKeys, recordContextKey } from '../../src/providers/glassSidebar/contextKeys';
import type { GlassHostMessage, GlassSection } from '../../src/providers/glassSidebar/protocol';
import { TableLibraryService } from '../../src/services/logicalModelService';
import type { SubjectAreaService } from '../../src/services/domainService';
import { tableHomesOf } from '../../src/services/tableHomes';
import { LayerService } from '../../src/services/layerService';
import { asThePageSeesIt } from './helpers/glassPageState';
import { writeLargeLibrary, type LargeLibrary } from './helpers/largeLibraryFixture';

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')) as { contributes: Contributions };
/** Generous for a loaded CI machine: the work it guards against held the host for 0.8–3 s at a time. */
const LONGEST_GAP_MS = 250;
const MARGIN = process.env.CI ? 2 : 1;

/** Run `work` while a 1 ms timer measures the longest gap between its ticks. */
async function longestGap<T>(work: () => Promise<T>): Promise<{ value: T; longest: number }> {
  let last = performance.now();
  let longest = 0;
  const tick = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 1);
  try {
    const value = await work();
    return { value, longest: Math.max(longest, performance.now() - last) };
  } finally {
    clearInterval(tick);
  }
}

describe('the Relationships view on a 2,000-table, 30,000-Ref library never holds the host for long', () => {
  let root: string;
  let lib: LargeLibrary;
  let service: TableLibraryService;
  const noDiagrams = { listSubjectAreas: () => [] } as unknown as SubjectAreaService;
  let tree: RelationshipsTreeProvider;

  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'erd-large-stalls-')));
    lib = writeLargeLibrary(root);
    service = new TableLibraryService(root, '.erd-studio');
    // The parse and the attach: one call each, done first (see the header).
    service.readRelationshipsFile(lib.relationshipsFile);
    service.libraryAttachment();
    // Wired as extension.ts wires it: each table's layer, the layers, where a Ref is written.
    const layers = new LayerService(root, '.erd-studio');
    tree = new RelationshipsTreeProvider(
      service, noDiagrams, root, '.erd-studio', undefined,
      () => tableHomesOf(service.listTableFiles()),
      () => layers.getAllLayers(),
      (rel) => service.relationshipLocation(rel),
    );
  }, 120_000);

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('works the relationships out a slice at a time', { timeout: 120_000 }, async () => {
    const { value: rows, longest } = await longestGap(() => tree.getChildren());
    expect(rows.length).toBeGreaterThan(0);
    expect(tree.builds).toBe(1);
    expect(longest).toBeLessThan(LONGEST_GAP_MS * MARGIN);
  });

  it('lists again for the filter, the grouping and the row details without reading anything', { timeout: 60_000 }, async () => {
    const { longest } = await longestGap(async () => {
      tree.setFilter('entity_0042');
      await tree.getChildren();
      tree.setFilter('');
      tree.setGrouping('file');
      await tree.getChildren();
      tree.setGrouping('table');
      return tree.getChildren();
    });
    expect(tree.builds).toBe(1);
    expect(longest).toBeLessThan(LONGEST_GAP_MS * MARGIN);
  });

  it('the glass sidebar lists the open card a slice at a time, and sends its 2,000 rows once', { timeout: 120_000 }, async () => {
    _resetContextKeys();
    recordContextKey('erdStudio.hasProject', true);
    recordContextKey('erdStudio.hasLogicalModelsDir', true);
    recordContextKey('erdStudio.glassSidebar', true);
    const exec = vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
    try {
      const glass = new GlassSidebarProvider(vscode.Uri.file('/ext') as vscode.Uri, pkg.contributes);
      let receive: (m: unknown) => void = () => {};
      const posted: GlassHostMessage[] = [];
      const sizes: number[] = [];
      const record = asThePageSeesIt<GlassHostMessage>((m) => posted.push(m));
      glass.resolveWebviewView({
        visible: true, show: () => {}, onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }),
        webview: {
          options: {}, html: '', cspSource: 'https://webview.test',
          asWebviewUri: (u: { path: string }) => ({ toString: () => `https://webview.test${u.path}` }),
          postMessage: async (m: GlassHostMessage) => { if (m.type === 'state') sizes.push(JSON.stringify(m).length); record(m); return true; },
          onDidReceiveMessage: (fn: (m: unknown) => void) => { receive = fn; return { dispose() {} }; },
        },
      } as unknown as vscode.WebviewView);
      glass.setSource('relationships', tree, undefined, { onlyWhileShown: true });
      const section = (): GlassSection | undefined => posted.filter((m): m is Extract<GlassHostMessage, { type: 'state' }> & { sections: GlassSection[] } => m.type === 'state').at(-1)?.sections.find((s) => s.key === 'relationships');
      const { longest } = await longestGap(async () => {
        receive({ type: 'ready', folded: { relationships: false } });
        for (let i = 0; i < 2_000 && !(section()?.nodes.length && !section()?.busy); i++) await new Promise((r) => setTimeout(r, 5));
      });
      expect(section()!.nodes.map((n) => n.label)).toEqual(['Core', 'CRM']);
      expect(longest).toBeLessThan(LONGEST_GAP_MS * MARGIN);
      // Its rows went once; the busy bar's end and anything after carry none of them.
      expect(sizes.filter((n) => n > 64 * 1024)).toHaveLength(1);
      glass.dispose();
    } finally {
      exec.mockRestore();
      _resetContextKeys();
    }
  });

  it('one table changed: worked out again, still a slice at a time apart from the attach', { timeout: 120_000 }, async () => {
    const file = lib.tableFile(9);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').replace(/\n}\n$/, '\n  added_column INT\n}\n'));
    const later = new Date(Date.now() + 10_000);
    fs.utimesSync(file, later, later);
    tree.refresh();
    const { longest } = await longestGap(() => tree.getChildren());
    expect(tree.builds).toBe(2);
    // The library's attach over 30,000 Refs is one call (logicalModelService): what it costs is bounded here, loosely.
    expect(longest).toBeLessThan(1_000 * MARGIN);
  });
});
