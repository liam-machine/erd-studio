/**
 * The glass sidebar draws what is on screen, a page at a time
 * (GlassSidebarProvider): the page renders every row it is sent, so a row's
 * rows are sent `ROW_PAGE` at a time with a last **Show N more** row; a
 * collapsed row a tree can count is not even listed when it holds more than
 * the listing has room for; a section listed only while shown is not listed
 * while folded; a reveal of a row past a page shows the pages that reach it;
 * and a state carries only what changed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { GlassSidebarProvider, ROW_PAGE, SHOW_MORE_CONTEXT, type BridgedTree } from '../../src/providers/glassSidebar/GlassSidebarProvider';
import { _resetContextKeys, recordContextKey } from '../../src/providers/glassSidebar/contextKeys';
import type { Contributions } from '../../src/providers/glassSidebar/contributions';
import type { GlassHostMessage, GlassSection } from '../../src/providers/glassSidebar/protocol';
import { asThePageSeesIt } from './helpers/glassPageState';

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8')) as { contributes: Contributions };

type Node = { name: string; children?: Node[]; expanded?: boolean };

/** A tree that records which rows it was asked to list, and counts a row's rows without listing them. */
function tree(roots: Node[]): BridgedTree<Node> & { listedUnder: string[]; fire(): void } {
  const emitter = new vscode.EventEmitter();
  const listedUnder: string[] = [];
  return {
    listedUnder,
    getChildren: (n?: Node) => { listedUnder.push(n?.name ?? '<root>'); return n ? n.children ?? [] : roots; },
    getTreeItem: (n: Node) => {
      const state = n.children ? (n.expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None;
      const item = new vscode.TreeItem(n.name, state) as vscode.TreeItem;
      item.id = n.name;
      item.contextValue = 'logicalModel';
      return item;
    },
    childCount: (n: Node) => n.children?.length,
    getParent: (n: Node) => roots.find((r) => r.children?.includes(n)),
    onDidChangeTreeData: emitter.event as vscode.Event<unknown>,
    fire: () => emitter.fire(undefined),
  };
}

const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0)); };

function setUp() {
  const provider = new GlassSidebarProvider(vscode.Uri.file('/ext') as vscode.Uri, pkg.contributes);
  let receive: (m: unknown) => void = () => {};
  const posted: GlassHostMessage[] = [];
  const sizes: number[] = [];
  const record = asThePageSeesIt<GlassHostMessage>((m) => posted.push(m));
  provider.resolveWebviewView({
    visible: true, show: vi.fn(), onDidChangeVisibility: () => ({ dispose() {} }), onDidDispose: () => ({ dispose() {} }),
    webview: {
      options: {}, html: '', cspSource: 'https://webview.test',
      asWebviewUri: (u: { path: string }) => ({ toString: () => `https://webview.test${u.path}` }),
      postMessage: async (m: GlassHostMessage) => { if (m.type === 'state') sizes.push(JSON.stringify(m).length); record(m); return true; },
      onDidReceiveMessage: (fn: (m: unknown) => void) => { receive = fn; return { dispose() {} }; },
    },
  } as unknown as vscode.WebviewView);
  const section = (key: string): GlassSection => posted.filter((m): m is Extract<GlassHostMessage, { type: 'state' }> & { sections: GlassSection[] } => m.type === 'state').at(-1)!.sections.find((s) => s.key === key)!;
  return { provider, send: (m: unknown) => receive(m), posted, sizes, section };
}

const many = (prefix: string, n: number): Node[] => Array.from({ length: n }, (_, i) => ({ name: `${prefix}${String(i).padStart(4, '0')}` }));

beforeEach(() => {
  _resetContextKeys();
  recordContextKey('erdStudio.hasProject', true);
  recordContextKey('erdStudio.hasLogicalModelsDir', true);
  recordContextKey('erdStudio.glassSidebar', true);
  vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetContextKeys();
});

describe('a page of rows at a time', () => {
  it('lists a collapsed row of 1,200 only when opened, then 500 at a time with Show more', async () => {
    const big: Node = { name: 'big', children: many('t', 1_200) };
    const small: Node = { name: 'small', children: many('s', 3) };
    const t = tree([small, big]);
    const { provider, send, section } = setUp();
    provider.setSource('tables', t);
    send({ type: 'ready' });
    await flush();
    // The small row is listed ahead of an expand; the big one is not even asked for its rows.
    expect(t.listedUnder).toContain('small');
    expect(t.listedUnder).not.toContain('big');
    expect(section('tables').nodes.find((n) => n.label === 'big')!.childrenLoaded).toBe(false);

    const bigId = section('tables').nodes.find((n) => n.label === 'big')!.id;
    send({ type: 'expand', section: 'tables', id: bigId });
    await flush();
    let rows = section('tables').nodes.find((n) => n.label === 'big')!.children!;
    expect(rows).toHaveLength(ROW_PAGE + 1);
    expect(rows.at(-1)).toMatchObject({ contextValue: SHOW_MORE_CONTEXT, label: 'Show 500 more', description: '700 not shown', hasCommand: true, collapsible: 0 });

    // Show more is the row's click: the next page, then the last 200.
    send({ type: 'activate', section: 'tables', id: rows.at(-1)!.id });
    await flush();
    rows = section('tables').nodes.find((n) => n.label === 'big')!.children!;
    expect(rows).toHaveLength(2 * ROW_PAGE + 1);
    expect(rows.at(-1)).toMatchObject({ label: 'Show 200 more', description: '200 not shown' });
    send({ type: 'activate', section: 'tables', id: rows.at(-1)!.id });
    await flush();
    rows = section('tables').nodes.find((n) => n.label === 'big')!.children!;
    expect(rows).toHaveLength(1_200);
    expect(rows.some((n) => n.contextValue === SHOW_MORE_CONTEXT)).toBe(false);
  });

  it('pages the top level too', async () => {
    const t = tree(many('r', 700));
    const { provider, send, section } = setUp();
    provider.setSource('diagrams', t);
    send({ type: 'ready' });
    await flush();
    expect(section('diagrams').nodes).toHaveLength(ROW_PAGE + 1);
    expect(section('diagrams').nodes.at(-1)).toMatchObject({ contextValue: SHOW_MORE_CONTEXT, description: '200 not shown' });
  });

  it('a reveal of a row past the first page shows the pages that reach it', async () => {
    const big: Node = { name: 'big', children: many('t', 1_200) };
    const t = tree([big]);
    const { provider, send, section, posted } = setUp();
    provider.setSource('tables', t);
    send({ type: 'ready' });
    await flush();
    await provider.reveal('tables', big.children![900], { focus: true });
    await flush();
    const rows = section('tables').nodes.find((n) => n.label === 'big')!.children!;
    expect(rows).toHaveLength(1_000 + 1);
    const target = rows.find((n) => n.label === 't0900')!;
    expect(target).toBeDefined();
    const bigId = section('tables').nodes.find((n) => n.label === 'big')!.id;
    expect(posted.filter((m) => m.type === 'reveal').at(-1)).toMatchObject({ section: 'tables', id: target.id, expand: [bigId] });
  });
});

describe('a section listed only while shown', () => {
  it('is not listed while folded, says Loading until it is, and lists when the page unfolds it', async () => {
    const t = tree(many('rel', 3));
    const { provider, send, section } = setUp();
    provider.setSource('relationships', t, undefined, { onlyWhileShown: true });
    send({ type: 'ready' });
    await flush();
    send({ type: 'sectionsShown', open: ['diagrams', 'tables'] });
    await flush();
    expect(t.listedUnder).toEqual([]);
    expect(section('relationships').welcome[0].paragraphs[0].parts[0]).toMatchObject({ text: 'Loading relationships…' });
    // Said in words too, with a spinner, from the state the page has before it is unfolded (#396).
    expect(section('relationships').status).toMatchObject({ title: 'Loading relationships…', working: true });
    // A change while folded lists nothing.
    t.fire();
    await new Promise((r) => setTimeout(r, 200));
    expect(t.listedUnder).toEqual([]);
    send({ type: 'sectionsShown', open: ['diagrams', 'tables', 'relationships'] });
    await flush();
    expect(t.listedUnder).toEqual(['<root>']);
    expect(section('relationships').nodes.map((n) => n.label)).toEqual(['rel0000', 'rel0001', 'rel0002']);
    // Listed: the words go with the loading rows.
    expect(section('relationships').status).toBeUndefined();
  });

  it('says Loading, never its empty state, when the page was ready before the tree was set (#396)', async () => {
    // The glass view resolves while activation carries on: its page can be ready before setSource runs.
    const t = tree(many('rel', 3));
    let answer: () => void = () => {};
    const gate = new Promise<void>((r) => { answer = r; });
    const slow: BridgedTree<Node> = { ...t, getChildren: async (n?: Node) => { if (!n) await gate; return t.getChildren(n); } };
    const { provider, send, section } = setUp();
    send({ type: 'ready', folded: { relationships: true } });
    await flush();
    provider.setSource('relationships', slow, undefined, { onlyWhileShown: true });
    await new Promise((r) => setTimeout(r, 100));
    // Folded: the page's copy, drawn the moment the card opens, already says Loading.
    expect(section('relationships').welcome[0].paragraphs[0].parts[0]).toMatchObject({ text: 'Loading relationships…' });
    send({ type: 'sectionsShown', open: ['diagrams', 'tables', 'relationships'] });
    await flush();
    // Opened, while its first listing runs: Loading, with the words and the header's bar.
    expect(section('relationships').welcome[0].paragraphs[0].parts[0]).toMatchObject({ text: 'Loading relationships…' });
    expect(section('relationships').status).toMatchObject({ title: 'Loading relationships…', working: true });
    expect(section('relationships').busy).toBe(true);
    answer();
    await new Promise((r) => setTimeout(r, 100));
    await flush();
    expect(section('relationships').nodes.map((n) => n.label)).toEqual(['rel0000', 'rel0001', 'rel0002']);
  });

  it('a change while folded, during a listing still under way, is listed when the card opens again', async () => {
    // A slow root listing: it answers with the rows as they were when it was asked.
    let rows = many('old', 2);
    const emitter = new vscode.EventEmitter();
    const answers: Array<() => void> = [];
    const slow: BridgedTree<Node> = {
      getChildren: (n?: Node) => {
        if (n) return [];
        const snapshot = rows;
        return new Promise<Node[]>((resolve) => answers.push(() => resolve(snapshot)));
      },
      getTreeItem: (n: Node) => { const item = new vscode.TreeItem(n.name) as vscode.TreeItem; item.id = n.name; return item; },
      onDidChangeTreeData: emitter.event as vscode.Event<unknown>,
    };
    const { provider, send, section } = setUp();
    provider.setSource('relationships', slow, undefined, { onlyWhileShown: true });
    send({ type: 'ready', folded: { relationships: false } });
    await flush();
    expect(answers).toHaveLength(1);
    // Folded while it lists; the rows change and the tree says so; unfolded, all before the listing answers.
    send({ type: 'sectionsShown', open: ['diagrams', 'tables'] });
    await flush();
    rows = many('new', 3);
    emitter.fire(undefined);
    send({ type: 'sectionsShown', open: ['diagrams', 'tables', 'relationships'] });
    for (let i = 0; i < 10 && answers.length > 0; i++) {
      answers.shift()!();
      await new Promise((r) => setTimeout(r, 200));
      await flush();
    }
    expect(section('relationships').nodes.map((n) => n.label)).toEqual(['new0000', 'new0001', 'new0002']);
  });

  it('lists at once when the page says (on ready) it will draw it open', async () => {
    const t = tree(many('rel', 2));
    const { provider, send } = setUp();
    provider.setSource('relationships', t, undefined, { onlyWhileShown: true });
    send({ type: 'ready', folded: { relationships: false } });
    await flush();
    expect(t.listedUnder).toEqual(['<root>']);
  });
});

describe('a state carries only what changed', () => {
  it('sends an unchanged section as { key, same }, and its rows only when they changed', async () => {
    const tables = tree(many('t', 300));
    const diagramRows = many('d', 2);
    const diagrams = tree(diagramRows);
    const { provider, send, sizes } = setUp();
    const raw: GlassHostMessage[] = [];
    provider.setSource('tables', tables);
    provider.setSource('diagrams', diagrams);
    send({ type: 'ready' });
    await flush();
    // Capture the next message as sent (before the page's merge).
    const view = (provider as unknown as { view: { webview: { postMessage(m: GlassHostMessage): Promise<boolean> } } }).view;
    const post = view.webview.postMessage.bind(view.webview);
    view.webview.postMessage = async (m) => { raw.push(JSON.parse(JSON.stringify(m)) as GlassHostMessage); return post(m); };
    const before = sizes.at(-1)!;
    diagramRows.push({ name: 'd9999' });
    diagrams.fire();
    await new Promise((r) => setTimeout(r, 200));
    const state = raw.find((m) => m.type === 'state') as Extract<GlassHostMessage, { type: 'state' }>;
    expect(state.sections.find((s) => s.key === 'tables')).toEqual({ key: 'tables', same: true });
    expect(sizes.at(-1)!).toBeLessThan(before / 5);
  });

  it('a state the page did not get is never named as what it has: it is sent again, whole', async () => {
    const tableRows = many('t', 3);
    const tables = tree(tableRows);
    const { provider, send, section } = setUp();
    provider.setSource('tables', tables);
    send({ type: 'ready' });
    await flush();
    const view = (provider as unknown as { view: { webview: { postMessage(m: GlassHostMessage): Promise<boolean> } } }).view;
    const post = view.webview.postMessage.bind(view.webview);
    let deliver = false;
    view.webview.postMessage = async (m) => (deliver ? post(m) : false);
    // The tables change, and that state is lost on its way (the webview was going away, say).
    tableRows.push({ name: 't9999' });
    tables.fire();
    deliver = false;
    await new Promise((r) => setTimeout(r, 150));
    deliver = true;
    await new Promise((r) => setTimeout(r, 200));
    // The page has the new row: the lost state was sent again, rows and all (never as `same`).
    expect(section('tables').nodes.map((n) => n.label)).toContain('t9999');
  });
});

describe('a tooltip its tree builds on hover (resolveTreeItem)', () => {
  it('is built for no row while listing, then for the one row the page asks about, with the text it always had', async () => {
    const rows = many('rel', 700);
    const resolved: string[] = [];
    const t: BridgedTree<Node> = {
      getChildren: (n?: Node) => (n ? [] : rows),
      getTreeItem: (n: Node) => { const item = new vscode.TreeItem(n.name) as vscode.TreeItem; item.id = n.name; return item; },
      resolveTreeItem: (item: vscode.TreeItem, n: Node) => {
        resolved.push(n.name);
        item.tooltip = new vscode.MarkdownString(`**${n.name}** — stored in \`rels.dbml\` (line 4)\n\n$(warning) no column`);
        return item;
      },
    };
    const { provider, send, section, posted } = setUp();
    provider.setSource('relationships', t);
    send({ type: 'ready' });
    await flush();
    const listed = section('relationships').nodes;
    expect(listed).toHaveLength(ROW_PAGE + 1);
    expect(resolved).toEqual([]);
    const row = listed[3];
    expect(row.tooltip).toBeUndefined();
    expect(row.lazyTooltip).toBe(true);
    // Show more lists 200 more: still no tooltip built.
    send({ type: 'activate', section: 'relationships', id: listed.at(-1)!.id });
    await flush();
    expect(resolved).toEqual([]);

    send({ type: 'tooltip', section: 'relationships', id: row.id });
    await flush();
    expect(resolved).toEqual(['rel0003']);
    expect(posted.filter((m) => m.type === 'tooltip')).toEqual([
      { type: 'tooltip', section: 'relationships', id: row.id, tooltip: 'rel0003 — stored in rels.dbml (line 4)\n\nno column' },
    ]);
    // Asked again (the same listing): the tooltip built is kept, not built twice. An unknown row gets nothing.
    send({ type: 'tooltip', section: 'relationships', id: row.id });
    send({ type: 'tooltip', section: 'relationships', id: 'relationships:nope' });
    await flush();
    expect(resolved).toEqual(['rel0003']);
    expect(posted.filter((m) => m.type === 'tooltip')).toHaveLength(2);
  });

  it('a row whose tree gives its tooltip with the row keeps it, and is never asked about', async () => {
    const t = tree(many('t', 2));
    const withTip: BridgedTree<Node> = { ...t, getTreeItem: (n: Node) => { const item = t.getTreeItem(n) as vscode.TreeItem; item.tooltip = `${n.name} tip`; return item; }, resolveTreeItem: () => { throw new Error('never'); } };
    const { provider, send, section } = setUp();
    provider.setSource('tables', withTip);
    send({ type: 'ready' });
    await flush();
    expect(section('tables').nodes[0]).toMatchObject({ tooltip: 't0000 tip' });
    expect(section('tables').nodes[0].lazyTooltip).toBeUndefined();
  });
});
