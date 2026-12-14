/**
 * #420: a finished day's final heartbeat is kept until the Worker answers
 * 2xx, and tried again later while the Worker still takes its day.
 *
 * Before #420 the final went out once and was lost when that one request
 * failed (about one first-week install-day in six). The service is driven as
 * `telemetryService.test.ts` drives it: fake timers, a stubbed `fetch`, the
 * stateful vscode mock. The pending list is read by its globalState key only,
 * so these service tests also run, and fail, on a build from before #420.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import { TelemetryService, setTelemetryEndpointForTests, telemetry } from '../../src/services/telemetryService';
import type { HeartbeatBody } from '../../src/services/telemetryPayload';

const mock = vscode as unknown as {
  _resetMockConfiguration: () => void;
  _setMockTelemetryEnabled: (enabled: boolean) => void;
  createMockExtensionContext: (options: { storageRoot: string; extensionRoot: string; packageJSON?: unknown }) => vscode.ExtensionContext;
};

const PENDING = 'erdStudio.telemetry.pendingFinals';
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

let fetchMock: ReturnType<typeof vi.fn>;
let services: TelemetryService[] = [];

function makeContext(): vscode.ExtensionContext {
  const root = path.join(os.tmpdir(), 'erd-telemetry-420');
  return mock.createMockExtensionContext({ storageRoot: root, extensionRoot: root, packageJSON: { version: '2.0.17' } });
}

function startService(context = makeContext()): { service: TelemetryService; context: vscode.ExtensionContext } {
  const service = new TelemetryService(context);
  services.push(service);
  service.start();
  return { service, context };
}

function sent(): HeartbeatBody[] {
  return fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string) as HeartbeatBody);
}

const finals = (day: string) => sent().filter((b) => b.day === day && !b.features.heartbeatProvisional);
const pending = (context: vscode.ExtensionContext) => (context.globalState.get<{ body: HeartbeatBody }[]>(PENDING) ?? []).map((e) => e.body.day);

function useToday(): void {
  telemetry.activation('project_found', true, 2);
  telemetry.canvasOpened('logical', 'v5', 8);
  telemetry.feature('compare');
}

/** The next day's counters, as they will be sent: read straight from the stored counters. */
function todaysFeatures(context: vscode.ExtensionContext): Record<string, number> {
  return context.globalState.get<{ features: Record<string, number> }>('erdStudio.telemetry.counters')?.features ?? {};
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T10:00:00Z'));
  fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
  mock._resetMockConfiguration();
  mock._setMockTelemetryEnabled(true);
});

afterEach(() => {
  for (const s of services) s.dispose();
  services = [];
  setTelemetryEndpointForTests(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  mock._setMockTelemetryEnabled(true);
});

describe('#420: the final is kept until the Worker answers 2xx', () => {
  it('a final whose send threw is sent again, unchanged, and arrives', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warns = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { context } = startService();
    useToday();
    // The laptop wakes on the 9th: the first send fails before Wi-Fi is back.
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(finals('2026-12-08')).toHaveLength(1);
    expect(pending(context)).toEqual(['2026-12-08']);

    // Ten minutes later it goes again and the Worker answers 204.
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const both = finals('2026-12-08');
    expect(both).toHaveLength(2);
    expect(JSON.stringify(both[1])).toBe(JSON.stringify(both[0]));
    expect(pending(context)).toEqual([]);
    // Counted into the day it happened on, never shown or logged.
    expect(todaysFeatures(context)).toMatchObject({ heartbeatPostThrew: 1, heartbeatFinalRetried: 1 });
    expect(errors).not.toHaveBeenCalled();
    expect(warns).not.toHaveBeenCalled();
  });

  it('a final lost when the host ended mid-send goes again at the next start', async () => {
    const { context } = startService();
    useToday();
    // The window reloads while the final is in flight: no answer, no failure.
    fetchMock.mockImplementationOnce(() => new Promise(() => {}));
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    services[0].rollover();
    services[0].dispose();
    expect(finals('2026-12-08')).toHaveLength(1);

    // The next session, later that day.
    vi.setSystemTime(new Date('2026-12-09T15:00:00Z'));
    startService(context);
    await vi.advanceTimersByTimeAsync(0);
    expect(finals('2026-12-08')).toHaveLength(2);
    expect(pending(context)).toEqual([]);
    expect(todaysFeatures(context)).toMatchObject({ heartbeatFinalUnconfirmed: 1, heartbeatFinalRetried: 1 });
  });

  it('a 5xx is tried again; a 400 is given up at once', async () => {
    const { context } = startService();
    useToday();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(pending(context)).toEqual(['2026-12-08']);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(finals('2026-12-08')).toHaveLength(2);
    expect(pending(context)).toEqual([]);

    useToday();
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 400 }));
    vi.setSystemTime(new Date('2026-12-10T08:00:00Z'));
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(finals('2026-12-09')).toHaveLength(1);
    expect(pending(context)).toEqual([]);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(finals('2026-12-09')).toHaveLength(1);
    expect(todaysFeatures(context)).toMatchObject({ heartbeatPostRefused: 1, heartbeatFinalDropped: 1 });
  });

  it('backs off over about 40 hours, gives a final up after 12 tries, and never sends one the Worker would refuse as too old', async () => {
    const { context } = startService();
    useToday();
    fetchMock.mockRejectedValue(new TypeError('offline'));
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    await vi.advanceTimersByTimeAsync(HOUR);
    // 10, 20, 40, 80, 160 and 320 minutes apart, then every 6 hours.
    await vi.advanceTimersByTimeAsync(10 * HOUR);
    expect(finals('2026-12-08')).toHaveLength(6);
    await vi.advanceTimersByTimeAsync(40 * HOUR);
    expect(finals('2026-12-08')).toHaveLength(12);
    expect(pending(context)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(12);

    // Days still waiting when the install comes back 8 and 9 days later are too old for the Worker: dropped unsent.
    services[0].dispose();
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    vi.setSystemTime(new Date('2026-12-11T08:00:00Z'));
    const again = startService(context);
    useToday();
    vi.setSystemTime(new Date('2026-12-12T08:00:00Z'));
    again.service.rollover();
    // The 10th and 11th held only delivery counts: not use, so no final of their own.
    expect(pending(context)).toEqual(['2026-12-11']);
    again.service.dispose();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    vi.setSystemTime(new Date('2026-12-20T08:00:00Z'));
    startService(context);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(pending(context)).toEqual([]);
  });

  it('a final waiting when telemetry was turned off while ERD Studio was closed is forgotten, never sent', async () => {
    const { context } = startService();
    useToday();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    services[0].rollover();
    await vi.advanceTimersByTimeAsync(0);
    services[0].dispose();
    expect(pending(context)).toEqual(['2026-12-08']);
    // Off at the next start, with no change event: forgotten.
    mock._setMockTelemetryEnabled(false);
    fetchMock.mockClear();
    startService(context);
    expect(pending(context)).toEqual([]);
    // On again later: nothing from before is sent.
    mock._setMockTelemetryEnabled(true);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(finals('2026-12-08')).toHaveLength(0);
  });

  it('a clock set back keeps a final until its day is over again, then sends it', async () => {
    const { context, service } = startService();
    useToday();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    service.rollover();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date('2026-12-08T20:00:00Z'));
    service.flushFinals();
    expect(finals('2026-12-08')).toHaveLength(1);
    expect(pending(context)).toEqual(['2026-12-08']);
    vi.setSystemTime(new Date('2026-12-09T09:00:00Z'));
    service.flushFinals();
    await vi.advanceTimersByTimeAsync(0);
    expect(finals('2026-12-08')).toHaveLength(2);
    expect(pending(context)).toEqual([]);
  });

  it('an answer that lands after the window closed leaves no timer behind', async () => {
    let fail: (e: unknown) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    const { service } = startService();
    useToday();
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    service.rollover();
    service.dispose();
    fail(new TypeError('offline'));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('turning telemetry off forgets every waiting final', async () => {
    const { context } = startService();
    useToday();
    fetchMock.mockRejectedValue(new TypeError('offline'));
    vi.setSystemTime(new Date('2026-12-09T08:00:00Z'));
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(pending(context)).toEqual(['2026-12-08']);
    mock._setMockTelemetryEnabled(false);
    expect(pending(context)).toEqual([]);
    fetchMock.mockClear();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an interim copy is still sent once: a failed one is not tried again', async () => {
    const { context, service } = startService();
    useToday();
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    service.sendProvisional('error');
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(sent().filter((b) => b.features.heartbeatProvisional)).toHaveLength(1);
    expect(pending(context)).toEqual([]);
    expect(todaysFeatures(context).heartbeatPostThrew).toBeUndefined();
  });
});

describe('#420: the pending list (finalHeartbeats.ts, pure)', async () => {
  const fh = await import('../../src/services/finalHeartbeats');
  const body = (day: string, installId = 'id-1') => ({ v: 1, installId, day, features: {}, errors: {} }) as unknown as HeartbeatBody;

  it('keeps one final per day, the newest days, at most MAX_PENDING_FINALS', () => {
    let list = fh.queueFinal([], body('2026-12-01'));
    list = fh.queueFinal(list, body('2026-12-01'));
    expect(list.map((e) => e.body.day)).toEqual(['2026-12-01']);
    for (let d = 2; d <= 12; d++) list = fh.queueFinal(list, body(`2026-12-${String(d).padStart(2, '0')}`));
    expect(list).toHaveLength(fh.MAX_PENDING_FINALS);
    expect(list.at(-1)?.body.day).toBe('2026-12-12');
  });

  it('gives up a day the Worker would refuse (over 7 days old) or one out of tries; keeps one a clock set back has not finished', () => {
    const list = [
      { body: body('2026-12-01'), tries: 0 },
      { body: body('2026-12-02'), tries: 0 },
      { body: body('2026-12-08'), tries: fh.MAX_FINAL_TRIES - 1 },
      { body: body('2026-12-07'), tries: fh.MAX_FINAL_TRIES },
      { body: body('2026-12-09'), tries: 0 },
    ];
    const { keep, dropped } = fh.pruneFinals(list, '2026-12-09');
    expect(keep.map((e) => e.body.day)).toEqual(['2026-12-02', '2026-12-08', '2026-12-09']);
    expect(dropped).toBe(2);
  });

  it('is due when new, or 10 minutes after a try that ended or went unconfirmed', () => {
    const t = Date.UTC(2026, 11, 9, 8);
    const today = '2026-12-09';
    expect(fh.finalDue({ body: body('2026-12-08'), tries: 0 }, t, today)).toBe(true);
    expect(fh.finalDue({ body: body('2026-12-08'), tries: 1, lastTry: t - 9 * MINUTE }, t, today)).toBe(false);
    expect(fh.finalDue({ body: body('2026-12-08'), tries: 1, lastTry: t - 10 * MINUTE }, t, today)).toBe(true);
    // The wait doubles with each try, up to 6 hours.
    expect(fh.finalDue({ body: body('2026-12-08'), tries: 3, lastTry: t - 39 * MINUTE }, t, today)).toBe(false);
    expect(fh.finalDue({ body: body('2026-12-08'), tries: 3, lastTry: t - 40 * MINUTE }, t, today)).toBe(true);
    expect(fh.finalRetryGap(11)).toBe(6 * HOUR);
    // A day not over by this clock (set back) waits.
    expect(fh.finalDue({ body: body('2026-12-09'), tries: 0 }, t, today)).toBe(false);
    // A send still in flight (another window's, or this one's) is left alone.
    expect(fh.finalDue({ body: body('2026-12-08'), tries: 1, lastTry: t - 11 * MINUTE, handedAt: t - 30_000 }, t, today)).toBe(false);
  });

  it('retries 5xx, 408 and 429 only', () => {
    expect(fh.outcomeOfStatus(204)).toEqual({ kind: 'ok' });
    expect(fh.outcomeOfStatus(503)).toEqual({ kind: 'refused', retry: true });
    expect(fh.outcomeOfStatus(429)).toEqual({ kind: 'refused', retry: true });
    expect(fh.outcomeOfStatus(408)).toEqual({ kind: 'refused', retry: true });
    expect(fh.outcomeOfStatus(400)).toEqual({ kind: 'refused', retry: false });
    expect(fh.outcomeOfStatus(413)).toEqual({ kind: 'refused', retry: false });
  });

  it('reads only well-formed bodies of this contract for this install', () => {
    const stored = [
      { body: body('2026-12-08'), tries: 2, lastTry: 5, handedAt: 'x' },
      { body: body('2026-12-07', 'someone-else'), tries: 0 },
      { body: { ...body('2026-12-06'), v: 2 }, tries: 0 },
      { body: body('not-a-day'), tries: 0 },
      { body: body('2026-12-08'), tries: 0 },
      'junk',
    ];
    expect(fh.readPendingFinals(stored, 'id-1')).toEqual([{ body: body('2026-12-08'), tries: 2, lastTry: 5 }]);
    expect(fh.readPendingFinals({ not: 'a list' }, 'id-1')).toEqual([]);
  });
});

describe('#420: a day with only delivery counts is not due', async () => {
  const p = await import('../../src/services/telemetryPayload');
  it('sends nothing for a day whose only counts are how earlier finals fared', () => {
    const base = { ...p.emptyCounters('2026-12-08'), activation: 'project_found' as const };
    expect(p.heartbeatDue({ ...base, features: { heartbeatPostThrew: 3, heartbeatFinalDropped: 1 } }, '2026-12-09')).toBe(false);
    expect(p.heartbeatDue({ ...base, features: { heartbeatPostThrew: 3, compare: 1 } }, '2026-12-09')).toBe(true);
  });
});
