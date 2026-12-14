/**
 * Opening a large DBML diagram parses its files in worker threads first
 * (`SemanticEditorProvider.prefetchOpen` → `prefetchForOpen`), then reads it
 * as always, from the caches:
 *
 * - with the pool, a cold open of a diagram showing a hub table parses no
 *   table or relationships file in the host thread, and draws exactly what
 *   an open without the pool draws;
 * - the canvas is told the progress (`loading` with `step`, `done`, `total`):
 *   relationships, then tables, then drawing; `done` never goes back within a
 *   step and never passes `total`; at most one message per step per 100 ms;
 * - a small diagram stays in the host thread (no worker, no progress);
 * - without a worker, with a worker that dies or never answers, or with the
 *   canvas closed mid-prefetch, the open reads in the host thread as before.
 *
 * Counts only; the fake worker (`parseWorkerFakes.ts`) runs the real job
 * in-process, marked so its parses are not counted as the host thread's.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as DbmlParse from '@dbml/parse';

import { _resetMockWorkspace, createMockTextDocument, createMockWebviewPanel } from '../__mocks__/vscode';
import { DbmlParsePool } from '../../src/services/dbmlParsePool';
import { FakeParseWorker, inFakeWorker } from './parseWorkerFakes';
import { BIG, buildLargeLibraryProvider, openCanvas, relationshipsFilesParsed, tableFilesRead, writeLargeLibrary, type LargeLibrary } from './largeLibraryOpenFixture';

let lib: LargeLibrary;

beforeAll(() => {
  lib = writeLargeLibrary();
}, 120_000);

afterAll(() => {
  fs.rmSync(lib.root, { recursive: true, force: true });
});

beforeEach(() => {
  _resetMockWorkspace();
  FakeParseWorker.started = 0;
  FakeParseWorker.jobs = [];
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Parses made in the host thread while `fn` runs (not the fake worker's). */
async function hostParses<T>(fn: () => Promise<T>): Promise<{ result: T; texts: string[] }> {
  const proto = (DbmlParse as unknown as { MemoryProjectLayout: { prototype: { setSource(fp: unknown, text: string): unknown } } }).MemoryProjectLayout.prototype;
  const original = proto.setSource;
  const texts: string[] = [];
  proto.setSource = function setSource(this: unknown, fp: unknown, text: string) {
    if (!inFakeWorker.active) texts.push(text);
    return original.call(this, fp, text);
  };
  try {
    return { result: await fn(), texts };
  } finally {
    proto.setSource = original;
  }
}

const pool = (mode: ConstructorParameters<typeof FakeParseWorker>[0] = 'ok', extra: Partial<ConstructorParameters<typeof DbmlParsePool>[0]> = {}) =>
  new DbmlParsePool({ workerPath: 'fake', size: 3, createWorker: () => new FakeParseWorker(mode), ...extra });

type Loading = { type: string; payload?: { step?: string; done?: number; total?: number; tables?: number } };
const loadings = (posted: Loading[]) => posted.filter((m) => m.type === 'loading' && m.payload?.step !== undefined).map((m) => m.payload!);
const drawn = (posted: Loading[]) => {
  const loaded = posted.find((m) => m.type === 'domainLoaded')!.payload as unknown as { models: unknown[]; relationships: unknown[] };
  return { models: loaded.models, relationships: loaded.relationships };
};

describe('opening the hub diagram with the parse pool', () => {
  it('parses no table or relationships file in the host thread, and draws what an open without the pool draws', async () => {
    const inline = buildLargeLibraryProvider(lib.root);
    const without = await openCanvas(inline.provider, lib.bigDiagram);

    const { provider, library } = buildLargeLibraryProvider(lib.root);
    const parses = pool();
    provider.useParsePool(parses);
    const { result: canvas, texts } = await hostParses(() => openCanvas(provider, lib.bigDiagram));
    // The diagram itself is read in the host thread (a few lines); no table and no relationships file is.
    expect(texts.filter((t) => /^\s*Table\s/m.test(t))).toEqual([]);
    expect(texts.filter((t) => t.startsWith('// ERD Studio relationships'))).toEqual([]);
    expect(FakeParseWorker.jobs.length).toBeGreaterThan(0);
    // Every file the open needed was read, in the worker: the same set an open without the pool reads.
    expect(tableFilesRead(library, lib.semantic)).toEqual(tableFilesRead(inline.library, lib.semantic));
    expect(relationshipsFilesParsed(library, lib.semantic)).toEqual([`${BIG}/relationships/${BIG}.dbml`]);
    expect(drawn(canvas.posted)).toEqual(drawn(without.posted));
    parses.dispose();
  });

  it('tells the canvas its progress: relationships, then tables, then drawing; done never goes back nor past total', async () => {
    const { provider } = buildLargeLibraryProvider(lib.root);
    const parses = pool();
    provider.useParsePool(parses);
    // When each progress message left the host.
    const sentAt: Array<{ step: string; at: number }> = [];
    const post = (provider as unknown as { post: (webview: unknown, message: Loading) => void }).post.bind(provider);
    vi.spyOn(provider as unknown as { post: (webview: unknown, message: Loading) => void }, 'post').mockImplementation((webview, message) => {
      if (message.type === 'loading' && message.payload?.step !== undefined) sentAt.push({ step: message.payload.step, at: Date.now() });
      post(webview, message);
    });
    const canvas = await openCanvas(provider, lib.bigDiagram);
    const steps = loadings(canvas.posted);
    expect(steps.map((s) => s.step).filter((s, i, all) => s !== all[i - 1])).toEqual(['relationships', 'tables', 'drawing']);
    let last: { step?: string; done?: number } = {};
    for (const s of steps) {
      if (s.step === 'drawing') continue;
      expect(s.total).toBeGreaterThan(0);
      expect(s.done!).toBeLessThanOrEqual(s.total!);
      if (s.step === last.step) expect(s.done!).toBeGreaterThan(last.done!);
      last = s;
    }
    // The table count the canvas shows rides along.
    for (const s of steps) expect(s.tables).toBe(4);
    // Throttled: within a step, at most one message per 100 ms (a step's first is sent at once).
    for (let i = 1; i < sentAt.length; i++) {
      if (sentAt[i].step === sentAt[i - 1].step) expect(sentAt[i].at - sentAt[i - 1].at).toBeGreaterThanOrEqual(99);
    }
    expect(steps.filter((s) => s.step === 'tables').length).toBeLessThan(40);
    // The progress comes before the diagram.
    const types = canvas.posted.map((m) => m.type);
    expect(types.lastIndexOf('loading')).toBeLessThan(types.indexOf('domainLoaded'));
    parses.dispose();
  });

  it('through the real built worker (dist/dbmlParseWorker.js, built by test/globalSetup.ts): draws what an open without the pool draws', async () => {
    const builtWorker = path.resolve(__dirname, '../../dist/dbmlParseWorker.js');
    expect(fs.existsSync(builtWorker)).toBe(true);
    const inline = buildLargeLibraryProvider(lib.root);
    const without = await openCanvas(inline.provider, lib.bigDiagram);
    const { provider, library } = buildLargeLibraryProvider(lib.root);
    const parses = new DbmlParsePool({ workerPath: builtWorker, size: 2 });
    provider.useParsePool(parses);
    try {
      const { result: canvas, texts } = await hostParses(() => openCanvas(provider, lib.bigDiagram));
      expect(parses.started).toBeGreaterThan(0);
      // Every table and relationships file came from the worker threads.
      expect(texts.filter((t) => /^\s*Table\s/m.test(t))).toEqual([]);
      expect(texts.filter((t) => t.startsWith('// ERD Studio relationships'))).toEqual([]);
      expect(tableFilesRead(library, lib.semantic)).toEqual(tableFilesRead(inline.library, lib.semantic));
      expect(drawn(canvas.posted)).toEqual(drawn(without.posted));
    } finally {
      parses.dispose();
    }
  }, 60_000);

  it('a library where two schema folders share a name: the canvas context (the whole relationships index) is parsed in the pool too', async () => {
    const shared = writeLargeLibrary(600, 5);
    try {
      // A second schema folder holding a table of a name the first has: the library tells tables apart by identity.
      const twin = path.join(shared.semantic, 'crm', 'tables', 'other', 'tbl_0042.dbml');
      fs.mkdirSync(path.dirname(twin), { recursive: true });
      fs.writeFileSync(twin, 'Table other.tbl_0042 {\n  id int [pk]\n}\n');
      const inline = buildLargeLibraryProvider(shared.root);
      expect(inline.library.hasSharedNames()).toBe(true);
      const without = await hostParses(() => openCanvas(inline.provider, shared.bigDiagram));
      // Without the pool the context parses every table file in the host thread.
      expect(without.texts.filter((t) => /^\s*Table\s/m.test(t)).length).toBeGreaterThan(500);
      const { provider } = buildLargeLibraryProvider(shared.root);
      const parses = pool();
      provider.useParsePool(parses);
      const { result: canvas, texts } = await hostParses(() => openCanvas(provider, shared.bigDiagram));
      expect(texts.filter((t) => /^\s*Table\s/m.test(t))).toEqual([]);
      expect(texts.filter((t) => t.startsWith('// ERD Studio relationships'))).toEqual([]);
      const context = (posted: Loading[]) => posted.find((m) => m.type === 'canvasContext')?.payload;
      expect(context(canvas.posted)).toEqual(context(without.result.posted));
      parses.dispose();
    } finally {
      fs.rmSync(shared.root, { recursive: true, force: true });
    }
  }, 120_000);

  it('a small diagram stays in the host thread: no job, no progress', async () => {
    const { provider } = buildLargeLibraryProvider(lib.root);
    const parses = pool();
    provider.useParsePool(parses);
    const canvas = await openCanvas(provider, lib.smallDiagram);
    // A worker may have been started while the page loaded (the library holds a large relationships file); it read nothing.
    expect(FakeParseWorker.started).toBeLessThanOrEqual(1);
    expect(FakeParseWorker.jobs).toEqual([]);
    expect(loadings(canvas.posted)).toEqual([]);
    parses.dispose();
  });

  it('a worker starts while the page loads (before ready) when the library holds a large relationships file; not for a JSON diagram or a small library', async () => {
    const resolveOnly = async (provider: ReturnType<typeof buildLargeLibraryProvider>['provider'], file: string, text?: string) => {
      const document = createMockTextDocument(file, text ?? fs.readFileSync(file, 'utf-8'), { persist: true });
      const panel = createMockWebviewPanel();
      await provider.resolveCustomTextEditor(document as never, panel as never, {} as never);
      await new Promise((resolve) => setTimeout(resolve, 10));
      return panel;
    };
    const large = buildLargeLibraryProvider(lib.root);
    const parses = pool();
    large.provider.useParsePool(parses);
    const panel = await resolveOnly(large.provider, lib.bigDiagram);
    expect(parses.started).toBe(1);
    expect(FakeParseWorker.jobs).toEqual([]);
    // Opening it then uses that worker first (no second start for the relationships file).
    await panel._simulateMessage({ type: 'ready' });
    expect(FakeParseWorker.jobs[0]).toMatchObject({ kind: 'relationships' });
    parses.dispose();

    // A small library (the repository's native DBML fixture): no worker.
    const small = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-warm-small-'));
    try {
      fs.cpSync(path.resolve(__dirname, '../fixtures/dbml-native/.erd-studio'), path.join(small, '.erd-studio'), { recursive: true });
      const smallProvider = buildLargeLibraryProvider(small).provider;
      const smallPool = pool();
      smallProvider.useParsePool(smallPool);
      await resolveOnly(smallProvider, path.join(small, '.erd-studio', 'gold', 'diagrams', 'sales.dbml'));
      expect(smallPool.started).toBe(0);
      smallPool.dispose();
    } finally {
      fs.rmSync(small, { recursive: true, force: true });
    }
  });
});

/**
 * What the loading screen is told, in order, against what the open is doing.
 * The open runs: `postLoading` (the count, and the dbt line in a dbt project
 * whose schema yml is not read yet), the prefetch (its steps), dbt's
 * manifest, schema yml and catalog, then the diagram's read and its drawing.
 */
describe('the loading messages follow the open: the dbt line while dbt\'s files are read, drawing only after', () => {
  type Event = { kind: 'post'; payload: { tables?: number; reading?: string; step?: string; done?: number; total?: number } } | { kind: 'dbt'; what: string } | { kind: 'domainLoaded' };
  /** Open the hub diagram, recording each `loading` message and each dbt read as they happen. */
  async function timeline(options: { dbt: boolean; pool: boolean }): Promise<Event[]> {
    const events: Event[] = [];
    const { provider } = buildLargeLibraryProvider(lib.root, options.dbt ? { dbt: { onRead: (what) => events.push({ kind: 'dbt', what }) } } : {});
    const parses = options.pool ? pool() : null;
    provider.useParsePool(parses);
    const post = (provider as unknown as { post: (webview: unknown, message: Loading) => void }).post.bind(provider);
    vi.spyOn(provider as unknown as { post: (webview: unknown, message: Loading) => void }, 'post').mockImplementation((webview, message) => {
      if (message.type === 'loading') events.push({ kind: 'post', payload: message.payload ?? {} });
      if (message.type === 'domainLoaded') events.push({ kind: 'domainLoaded' });
      post(webview, message);
    });
    await openCanvas(provider, lib.bigDiagram);
    parses?.dispose();
    return events;
  }
  const at = (events: Event[], test: (e: Event) => boolean): number => events.findIndex(test);
  const isDbt = (what: string) => (e: Event) => e.kind === 'dbt' && e.what === what;
  const isStep = (step: string) => (e: Event) => e.kind === 'post' && e.payload.step === step;
  /** The last `loading` message before index `i`: what the screen says at that moment. */
  const shownAt = (events: Event[], i: number) => [...events.slice(0, i)].reverse().find((e): e is Extract<Event, { kind: 'post' }> => e.kind === 'post')?.payload;

  it('a dbt project, with the pool: count + dbt line, the file steps, the dbt line again while dbt\'s files are read, then drawing', async () => {
    const events = await timeline({ dbt: true, pool: true });
    const manifestStart = at(events, isDbt('manifest:start'));
    const ymlEnd = at(events, isDbt('yml:end'));
    const drawing = at(events, isStep('drawing'));
    const loaded = at(events, (e) => e.kind === 'domainLoaded');
    expect(manifestStart).toBeGreaterThan(-1);
    // The steps run before dbt's files are read, and drawing only after them, once, before the diagram.
    expect(at(events, isStep('relationships'))).toBeLessThan(manifestStart);
    expect(at(events, isStep('tables'))).toBeLessThan(manifestStart);
    expect(drawing).toBeGreaterThan(ymlEnd);
    expect(drawing).toBeLessThan(loaded);
    expect(events.filter(isStep('drawing'))).toHaveLength(1);
    // While dbt's files are read, the screen says so (and no step).
    for (const i of [manifestStart, ymlEnd]) expect(shownAt(events, i)).toEqual({ tables: 4, reading: 'dbt' });
    // In order: the count, the count with the dbt line, the steps, the dbt line, drawing.
    const posts = events.filter((e): e is Extract<Event, { kind: 'post' }> => e.kind === 'post').map((e) => e.payload.step ?? (e.payload.reading ? 'dbt' : e.payload.tables !== undefined ? 'count' : 'empty'));
    expect(posts.filter((p, i) => p !== posts[i - 1])).toEqual(['empty', 'dbt', 'relationships', 'tables', 'dbt', 'drawing']);
  });

  it('a dbt project, read in the host thread (no pool): count + dbt line until dbt\'s files are read, then the count alone; never a step', async () => {
    const events = await timeline({ dbt: true, pool: false });
    const ymlEnd = at(events, isDbt('yml:end'));
    expect(shownAt(events, at(events, isDbt('manifest:start')))).toEqual({ tables: 4, reading: 'dbt' });
    expect(events.filter((e) => e.kind === 'post' && e.payload.step !== undefined)).toEqual([]);
    // After dbt's files, before the (blocking) read: the dbt line comes down.
    const after = events.slice(ymlEnd).find((e) => e.kind === 'post');
    expect(after).toEqual({ kind: 'post', payload: { tables: 4 } });
    expect(shownAt(events, at(events, (e) => e.kind === 'domainLoaded'))).toEqual({ tables: 4 });
  });

  it('a plain project, with the pool: the count, the file steps, then drawing; never the dbt line', async () => {
    const events = await timeline({ dbt: false, pool: true });
    expect(events.some((e) => e.kind === 'post' && e.payload.reading !== undefined)).toBe(false);
    const posts = events.filter((e): e is Extract<Event, { kind: 'post' }> => e.kind === 'post').map((e) => e.payload.step ?? (e.payload.tables !== undefined ? 'count' : 'empty'));
    expect(posts.filter((p, i) => p !== posts[i - 1])).toEqual(['empty', 'count', 'relationships', 'tables', 'drawing']);
  });

  it('a plain project read in the host thread: the count alone', async () => {
    const events = await timeline({ dbt: false, pool: false });
    expect(events.filter((e) => e.kind === 'post').map((e) => (e as Extract<Event, { kind: 'post' }>).payload)).toEqual([{}, { tables: 4 }]);
  });
});

describe('when the pool cannot help, the open reads in the host thread as before', () => {
  for (const [label, make] of [
    ['no worker file', () => new DbmlParsePool({ workerPath: '/nowhere/dbmlParseWorker.js' })],
    ['a worker that dies', () => pool('crash')],
    ['a worker that never answers', () => pool('silent', { timeoutMs: 30 })],
  ] as const) {
    it(label, async () => {
      const inline = buildLargeLibraryProvider(lib.root);
      const without = await openCanvas(inline.provider, lib.bigDiagram);
      const { provider } = buildLargeLibraryProvider(lib.root);
      const parses = make();
      provider.useParsePool(parses);
      const canvas = await openCanvas(provider, lib.bigDiagram);
      expect(drawn(canvas.posted)).toEqual(drawn(without.posted));
      parses.dispose();
    }, 60_000);
  }

  it('the canvas closed mid-prefetch: what nobody else waits for is not parsed, and nothing is drawn', async () => {
    const workers: FakeParseWorker[] = [];
    const { provider, library } = buildLargeLibraryProvider(lib.root);
    const parses = new DbmlParsePool({ workerPath: 'fake', size: 1, createWorker: () => { const w = new FakeParseWorker('held'); workers.push(w); return w; } });
    provider.useParsePool(parses);
    const document = createMockTextDocument(lib.bigDiagram, fs.readFileSync(lib.bigDiagram, 'utf-8'), { persist: true });
    const panel = createMockWebviewPanel();
    await provider.resolveCustomTextEditor(document as never, panel as never, {} as never);
    const ready = panel._simulateMessage({ type: 'ready' });
    await vi.waitFor(() => expect(FakeParseWorker.jobs.length).toBe(1));
    panel.dispose();
    workers[0].release();
    await ready;
    // One job had started; the queued ones (the members' tables) were dropped with the canvas.
    expect(FakeParseWorker.jobs).toHaveLength(1);
    expect((panel._postedMessages as Loading[]).some((m) => m.type === 'domainLoaded')).toBe(false);
    expect(tableFilesRead(library, lib.semantic)).toEqual([]);
    parses.dispose();
  });
});

describe('a library that still holds YAML tables (#396)', () => {
  /** A copy of the large library with one YAML table in `logical-models/`: the open then attaches the whole library. */
  function mixedCopy(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-large-mixed-'));
    fs.cpSync(lib.root, root, { recursive: true });
    const dir = path.join(root, '.erd-studio', 'logical-models');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'legacy_note.yml'), 'name: legacy_note\ncolumns:\n  - name: id\n    type: int\n    pk: true\n');
    return root;
  }

  it('reads its DBML files in the pool: no relationships or DBML table file in the host thread, the same drawing', async () => {
    const root = mixedCopy();
    try {
      const inline = buildLargeLibraryProvider(root);
      const without = await openCanvas(inline.provider, path.join(root, '.erd-studio', BIG, 'diagrams', 'core.dbml'));
      const { provider, library } = buildLargeLibraryProvider(root);
      const parses = pool();
      provider.useParsePool(parses);
      const { result: canvas, texts } = await hostParses(() => openCanvas(provider, path.join(root, '.erd-studio', BIG, 'diagrams', 'core.dbml')));
      expect(FakeParseWorker.jobs.length).toBeGreaterThan(0);
      expect(texts.filter((t) => t.startsWith('// ERD Studio relationships'))).toEqual([]);
      expect(texts.filter((t) => /^\s*Table\s/m.test(t))).toEqual([]);
      // The whole library is what this open reads (every DBML table file), in the worker; the YAML stays in the host.
      expect(tableFilesRead(library, path.join(root, '.erd-studio'))).toEqual(tableFilesRead(inline.library, path.join(root, '.erd-studio')));
      expect(drawn(canvas.posted)).toEqual(drawn(without.posted));
      parses.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 300_000);

  it('an all-YAML library plans nothing for the pool: no worker, its open as before', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erd-all-yaml-'));
    try {
      const dir = path.join(root, '.erd-studio', 'logical-models');
      fs.mkdirSync(dir, { recursive: true });
      for (const name of ['customer', 'order']) fs.writeFileSync(path.join(dir, `${name}.yml`), `name: ${name}\ncolumns:\n  - name: id\n    type: int\n    pk: true\n`);
      const { library } = buildLargeLibraryProvider(root);
      expect(library.openReadPlan([{ name: 'customer' }, { name: 'order' }])).toEqual({ tables: [], relationships: [] });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
