// @vitest-environment jsdom
/**
 * The loading screen inside the editor (App): React's first frame is the
 * page's static loading markup, the host's step messages drive it, the
 * diagram replaces it, and nothing brings it back over a drawn canvas (a
 * stage switch, a refresh, a stray `loading`). The error pages still take
 * its place, and a Retry counts its seconds afresh.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const mockVsCode = vi.hoisted(() => ({
  postMessage: vi.fn(),
  getState: vi.fn(),
  setState: vi.fn(),
}));

vi.mock('../../webview/hooks/useVsCodeApi', () => ({
  useVsCodeApi: () => mockVsCode,
  getVsCodeApi: () => mockVsCode,
}));

import { App } from '../../webview/App';
import { useEditorStore } from '../../webview/store/editorStore';
import { LOADING_PATIENCE_LINE } from '../../webview/lib/hostLoading';

const initialStoreState = useEditorStore.getState();
let clock = 0;

// React Flow measures with a ResizeObserver, which jsdom lacks.
class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= NoopResizeObserver;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  clock = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  useEditorStore.setState(initialStoreState, true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function advance(ms: number) {
  act(() => {
    clock += ms;
    vi.advanceTimersByTime(ms);
  });
}

function postFromHost(data: unknown) {
  act(() => {
    window.dispatchEvent(new MessageEvent('message', { data }));
  });
}

const domainPayload = {
  schemaVersion: 5, domain: 'preview', layer: 'silver', stage: 'logical',
  description: '', models: [], relationships: [], viewConfig: {}, readOnly: false,
};

const loadingScreen = () => document.querySelector('.loading-screen');
const elapsedText = () => document.querySelector('.loading-screen__elapsed')?.textContent;

describe('the loading screen in the editor', () => {
  it('React\'s first frame is the page\'s static loading markup, byte for byte', () => {
    const provider = fs.readFileSync(path.resolve(__dirname, '../../src/providers/SemanticEditorProvider.ts'), 'utf8');
    const staticMarkup = /const loadingMarkup = '([^']*)';/.exec(provider)?.[1];
    expect(staticMarkup).toBeTruthy();
    const { container } = render(<App />);
    expect(container.innerHTML).toBe(staticMarkup);
  });

  it('a slow open: the count, then each step with its bar, then the diagram', () => {
    render(<App />);
    postFromHost({ type: 'loading', payload: {} });
    postFromHost({ type: 'loading', payload: { tables: 6 } });
    postFromHost({ type: 'loading', payload: { step: 'relationships', done: 1, total: 3 } });
    // The count stays on line 1 through the steps.
    expect(screen.getByText('Loading 6 tables…')).toBeTruthy();
    expect(document.querySelector('.loading-screen__step')?.textContent).toBe('Reading relationship files: 1 of 3');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('1');
    postFromHost({ type: 'loading', payload: { step: 'tables', done: 4, total: 6 } });
    expect(document.querySelector('.loading-screen__step')?.textContent).toBe('Reading table files: 4 of 6');
    postFromHost({ type: 'loading', payload: { step: 'drawing' } });
    expect(document.querySelector('.loading-screen__step')?.textContent).toBe('Drawing the diagram…');
    advance(12_000);
    expect(elapsedText()).toBe('12 seconds so far');
    expect(screen.getByText(LOADING_PATIENCE_LINE)).toBeTruthy();

    postFromHost({ type: 'domainLoaded', payload: domainPayload });
    expect(loadingScreen()).toBeNull();
  });

  it('nothing brings the loading screen back over a drawn canvas', () => {
    render(<App />);
    postFromHost({ type: 'domainLoaded', payload: domainPayload });
    expect(loadingScreen()).toBeNull();
    // A stray loading message, a refresh's payload, a stage reply: the canvas stays.
    postFromHost({ type: 'loading', payload: { tables: 6, step: 'tables', done: 1, total: 6 } });
    expect(loadingScreen()).toBeNull();
    postFromHost({ type: 'domainLoaded', payload: domainPayload });
    postFromHost({ type: 'stageData', payload: { ...domainPayload, stage: 'physical' } });
    expect(loadingScreen()).toBeNull();
  });

  it('a diagram with tables: the screen stays over the canvas as "Drawing the diagram…" until the tables are measured, then never again', () => {
    render(<App />);
    advance(1_000);
    postFromHost({ type: 'loading', payload: { tables: 2 } });
    const models = ['a', 'b'].map((name) => ({ name, description: '', columns: [{ name: 'id', dataType: 'INT', description: '', isPrimaryKey: true, isForeignKey: false, isNaturalKey: false }] }));
    postFromHost({ type: 'domainLoaded', payload: { ...domainPayload, models, viewConfig: { positions: { a: { x: 0, y: 0 }, b: { x: 300, y: 0 } } } } });
    // The canvas is there, under the screen.
    expect(document.querySelector('.editor-canvas')).not.toBeNull();
    const cover = loadingScreen();
    expect(cover?.classList.contains('loading-screen--cover')).toBe(true);
    expect(screen.getByText('Loading 2 tables…')).toBeTruthy();
    expect(document.querySelector('.loading-screen__step')?.textContent).toBe('Drawing the diagram…');
    // The seconds carry on from the page's start.
    advance(1_000);
    expect(elapsedText()).toBe('2 seconds so far');
    // jsdom never measures a table, so the safety net lifts it.
    advance(15_000);
    expect(loadingScreen()).toBeNull();
    postFromHost({ type: 'stageData', payload: { ...domainPayload, models, stage: 'physical' } });
    postFromHost({ type: 'domainLoaded', payload: { ...domainPayload, models } });
    advance(100);
    expect(loadingScreen()).toBeNull();
  });

  it('the not-a-diagram page and the load-error page take its place, unchanged', () => {
    render(<App />);
    postFromHost({ type: 'loading', payload: { tables: 6, step: 'tables' } });
    postFromHost({ type: 'error', payload: { message: 'This file is a template, not a diagram.', kind: 'not-a-domain' } });
    expect(loadingScreen()).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('This file is a template');
    expect(screen.queryByText('Retry')).toBeNull();
    expect(screen.getByText('Open as Text')).toBeTruthy();
  });

  it('a large open in a dbt project: the dbt line, the file steps over it while they run, the dbt line again while dbt\'s files are read, then drawing', () => {
    render(<App />);
    const line2 = () => document.querySelector('.loading-screen__step')?.textContent;
    const bar = () => screen.queryByRole('progressbar');
    advance(400);
    postFromHost({ type: 'loading', payload: {} });
    postFromHost({ type: 'loading', payload: { tables: 6, reading: 'dbt' } });
    expect(line2()).toBe('Reading your dbt project\'s files…');
    // The prefetch: its steps (they carry no `reading`) show while their own work runs.
    postFromHost({ type: 'loading', payload: { tables: 6, step: 'relationships', done: 0, total: 1 } });
    expect(line2()).toBe('Reading relationship files: 0 of 1');
    postFromHost({ type: 'loading', payload: { tables: 6, step: 'tables', done: 4, total: 6 } });
    expect(line2()).toBe('Reading table files: 4 of 6');
    expect(bar()?.getAttribute('aria-valuenow')).toBe('4');
    // The step's count complete: the open has moved on, and dbt's files are still to read.
    postFromHost({ type: 'loading', payload: { tables: 6, step: 'tables', done: 6, total: 6 } });
    expect(line2()).toBe('Reading your dbt project\'s files…');
    expect(bar()).toBeNull();
    // The host says so too, then (after dbt's manifest, schema yml and catalog) drawing.
    postFromHost({ type: 'loading', payload: { tables: 6, reading: 'dbt' } });
    expect(line2()).toBe('Reading your dbt project\'s files…');
    expect(screen.getByText('Loading 6 tables…')).toBeTruthy();
    postFromHost({ type: 'loading', payload: { tables: 6, step: 'drawing' } });
    expect(line2()).toBe('Drawing the diagram…');
  });

  it('an open read in the host thread posts no step: the spinner, the count and the seconds, never an old step', () => {
    render(<App />);
    const line2 = () => document.querySelector('.loading-screen__step')?.textContent;
    // An earlier open's step left on screen, then the next `loading` without a step replaces it.
    postFromHost({ type: 'loading', payload: { tables: 6, step: 'tables', done: 2, total: 6 } });
    postFromHost({ type: 'loading', payload: {} });
    postFromHost({ type: 'loading', payload: { tables: 2202 } });
    advance(12_000);
    expect(document.querySelector('.editor-message__spinner')).toBeTruthy();
    expect(screen.getByText(`Loading ${(2202).toLocaleString()} tables…`)).toBeTruthy();
    expect(line2()).toBe('');
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(elapsedText()).toBe('12 seconds so far');
  });

  it('a Retry starts from nothing: no step of the failed open comes back', () => {
    render(<App />);
    postFromHost({ type: 'loading', payload: { tables: 6, reading: 'dbt' } });
    postFromHost({ type: 'loading', payload: { tables: 6, step: 'relationships', done: 0, total: 1 } });
    postFromHost({ type: 'error', payload: { message: 'Invalid JSON in domain file', kind: 'domain-file' } });
    fireEvent.click(screen.getByText('Retry'));
    advance(400);
    expect(document.querySelector('.loading-screen__step')?.textContent).toBe('');
    expect(screen.getByText('Loading diagram…')).toBeTruthy();
    postFromHost({ type: 'loading', payload: {} });
    expect(document.querySelector('.loading-screen__step')?.textContent).toBe('');
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('a Retry counts its seconds from the click, not from the page\'s start', () => {
    render(<App />);
    advance(30_000);
    postFromHost({ type: 'error', payload: { message: 'Invalid JSON in domain file', kind: 'domain-file' } });
    fireEvent.click(screen.getByText('Retry'));
    expect(loadingScreen()?.classList.contains('loading-screen--quiet')).toBe(true);
    expect(elapsedText()).toBe('');
    advance(2_000);
    expect(elapsedText()).toBe('2 seconds so far');
  });
});
