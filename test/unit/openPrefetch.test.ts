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

  it('a small diagram stays in the host thread: no worker, no progress', async () => {
    const { provider } = buildLargeLibraryProvider(lib.root);
    const parses = pool();
    provider.useParsePool(parses);
    const canvas = await openCanvas(provider, lib.smallDiagram);
    expect(FakeParseWorker.started).toBe(0);
    expect(loadings(canvas.posted)).toEqual([]);
    parses.dispose();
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
