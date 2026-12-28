// @vitest-environment jsdom
/**
 * #319 — a canvas action that failed on ERD Studio's side: the host's `error`
 * message carries Send Feedback's prefill, and the error toast over the live
 * canvas offers the button.
 *
 *  - the toast shows the host's words and a Send Feedback button, which opens
 *    the dialog filled in with the host's prefill (the cause is there, never
 *    in the toast);
 *  - an error without a prefill (a refusal, a problem in the user's files)
 *    has no button, as before;
 *  - the next error, a dismissal and a fresh diagram each drop the prefill,
 *    so a button never outlives the failure it belongs to;
 *  - the report's recent errors keep the cause.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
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
import type { DisplaySubjectArea } from '../../src/types/display';

const initialStoreState = useEditorStore.getState();

const emptySubjectArea = {
  schemaVersion: 6, domain: 'sales', layer: 'gold', stage: 'logical', description: '',
  models: [], relationships: [], viewConfig: {}, readOnly: false, positionDraggable: true,
} as unknown as DisplaySubjectArea;

const OURS = "Saving this diagram's layout hit a problem in ERD Studio while writing the positions, so the tables you moved were not saved. This isn't something you did. Please send us a report.";
const PREFILL = { kind: 'bug', title: "Saving this diagram's layout failed", description: "Saving this diagram's layout hit a problem while writing the positions.\n\nError: boom" };

function host(data: unknown) {
  act(() => { window.dispatchEvent(new MessageEvent('message', { data })); });
}

function openApp() {
  render(<App />);
  host({ type: 'domainLoaded', payload: emptySubjectArea, welcomeDismissed: true, logicalOnly: true });
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  mockVsCode.getState.mockReset();
  useEditorStore.setState(initialStoreState, true);
});

afterEach(() => cleanup());

describe('a handler failure of ours on the canvas (#319)', () => {
  it('shows the host\'s words with Send Feedback, which opens the dialog filled in by the host', () => {
    openApp();
    host({ type: 'error', payload: { message: OURS, feedback: PREFILL } });

    expect(screen.getByRole('alert').textContent).toContain(OURS);
    expect(screen.getByRole('alert').textContent).not.toContain('boom');
    fireEvent.click(screen.getByRole('button', { name: 'Send Feedback' }));

    const state = useEditorStore.getState();
    expect(state.feedbackDialogOpen).toBe(true);
    expect(state.feedbackPrefill).toEqual(PREFILL);
    // The toast went with the click, and its prefill with it.
    expect(state.error).toBeNull();
    expect(state.errorFeedback).toBeNull();
  });

  it('an error without a prefill has no button', () => {
    openApp();
    host({ type: 'error', payload: { message: 'Failed to add column: x.dbml has unsaved changes. Save or revert it, then try again.' } });
    expect(screen.getByRole('alert').textContent).toContain('has unsaved changes');
    expect(screen.queryByRole('button', { name: 'Send Feedback' })).toBeNull();
  });

  it('the next error, a dismissal and a fresh diagram each drop the button', () => {
    openApp();
    host({ type: 'error', payload: { message: OURS, feedback: PREFILL } });
    host({ type: 'error', payload: { message: 'Failed to add column: Column "a" already exists.' } });
    expect(screen.queryByRole('button', { name: 'Send Feedback' })).toBeNull();
    expect(useEditorStore.getState().errorFeedback).toBeNull();

    host({ type: 'error', payload: { message: OURS, feedback: PREFILL } });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(useEditorStore.getState().errorFeedback).toBeNull();

    host({ type: 'error', payload: { message: OURS, feedback: PREFILL } });
    act(() => useEditorStore.getState().setDomain(emptySubjectArea));
    expect(useEditorStore.getState().error).toBeNull();
    expect(useEditorStore.getState().errorFeedback).toBeNull();
  });

  it('the report\'s recent errors keep the cause the toast no longer shows', () => {
    openApp();
    host({ type: 'error', payload: { message: OURS, feedback: PREFILL } });
    expect(JSON.stringify(useEditorStore.getState().recentErrors)).toContain('Error: boom');
  });
});

describe('the sample-rows safety net on the canvas (#409): Send Feedback and Open File', () => {
  const NET = 'Failed to remove column: ERD Studio stopped this edit: it could not change the sample data (records, line 9) of gold/tables/gold/dim_region.dbml safely. Nothing was changed. '
    + 'This is a bug in ERD Studio, not something in your file. To make the edit now, change the records block in gold/tables/gold/dim_region.dbml by hand, or remove it (its sample rows go with it).';
  const AT = { file: '.erd-studio/gold/tables/gold/dim_region.dbml', line: 9 };

  it('offers Send Feedback, then Open File, which asks the host to open the file at the line', () => {
    openApp();
    host({ type: 'error', payload: { message: NET, feedback: PREFILL, openFile: AT } });
    expect(screen.getByRole('alert').textContent).toContain('This is a bug in ERD Studio');
    const labels = screen.getAllByRole('button').map((b) => b.textContent).filter((t) => t === 'Send Feedback' || t === 'Open File');
    expect(labels).toEqual(['Send Feedback', 'Open File']);

    fireEvent.click(screen.getByRole('button', { name: 'Open File' }));
    expect(mockVsCode.postMessage).toHaveBeenCalledWith({ type: 'openNotedFile', payload: AT });
    // The click dismisses the toast, and its file with it.
    expect(useEditorStore.getState().error).toBeNull();
    expect(useEditorStore.getState().errorOpenFile).toBeNull();
  });

  it('the next error without a file drops Open File', () => {
    openApp();
    host({ type: 'error', payload: { message: NET, feedback: PREFILL, openFile: AT } });
    host({ type: 'error', payload: { message: 'Failed to add column: Column "a" already exists.' } });
    expect(screen.queryByRole('button', { name: 'Open File' })).toBeNull();
    expect(useEditorStore.getState().errorOpenFile).toBeNull();
  });
});

describe('a comparison that failed (#487)', () => {
  const FAILED = { type: 'discrepancyReport', payload: null, failed: true };
  const comparing = () => useEditorStore.getState().discrepancyVisible;
  function openComparing() {
    render(<App />);
    host({ type: 'domainLoaded', payload: emptySubjectArea, welcomeDismissed: true });
    act(() => { useEditorStore.getState().setDiscrepancyVisible(true); });
    expect(screen.getAllByText('Comparing with dbt').length).toBeGreaterThan(0);
  }

  it('puts the pill out and keeps the message, with Open File', () => {
    openComparing();
    host(FAILED);
    host({ type: 'error', payload: { message: "Can't compare with dbt: sales.dbml has a mistake on line 1, column 10. Fix it, then compare again.", kind: 'compare', openFile: { file: '.erd-studio/gold/diagrams/sales.dbml', line: 1 } } });
    expect(comparing()).toBe(false);
    expect(screen.queryByText('Comparing with dbt')).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain("Can't compare with dbt");
    expect(screen.getByRole('button', { name: 'Open File' })).toBeTruthy();
  });

  it('one click on Compare with dbt tries again, and takes the old message away', () => {
    openComparing();
    host(FAILED);
    host({ type: 'error', payload: { message: OURS, kind: 'compare', feedback: PREFILL } });
    mockVsCode.postMessage.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /^dbt/ }));
    fireEvent.click(screen.getByText('Compare with dbt'));
    expect(mockVsCode.postMessage).toHaveBeenCalledWith({ type: 'toggleDiscrepancy', payload: { enabled: true, compareAgainst: 'physical' } });
    expect(comparing()).toBe(true);
    expect(useEditorStore.getState().error).toBeNull();
  });

  it('a plain null (the answer to Stop) never closes a comparison started since', () => {
    openComparing();
    host({ type: 'discrepancyReport', payload: null });
    expect(comparing()).toBe(true);
  });
});
