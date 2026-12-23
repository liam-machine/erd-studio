/**
 * Usage telemetry's half of the host-lag monitor (`src/services/hostLag.ts`):
 * every gap of 1 s or more is counted under one fixed range key
 * (`hostWaitFeature`), split by whether ERD Studio work overlapped it; an idle
 * gap of 1 s to 2 min is `hostStarved`, a longer one (sleep) counts nothing.
 * Never a time, a span's name or a CPU figure. Both sides of the contract
 * carry the keys, an oversized day keeps them, and the monitor's `onBlock`
 * reaches the facade.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

import {
  FEATURES,
  HEARTBEAT_SOFT_LIMIT,
  HOST_HELD_FEATURES,
  HOST_WAIT_FEATURES,
  buildHeartbeat,
  emptyCounters,
  heartbeatBytes,
  hostHeldFeature,
  hostWaitFeature,
  provisionalBody,
  trimHeartbeat,
  type HeartbeatBody,
  type HostWait,
} from '../../src/services/telemetryPayload';
import { TelemetryService, setTelemetryEndpointForTests, telemetry } from '../../src/services/telemetryService';
import { startHostLagMonitor, type HostBlock } from '../../src/services/hostLag';
import type { Logger } from '../../src/services/logger';

const REPO_ROOT = path.resolve(__dirname, '../..');
const busy = (gapMs: number, erdStudioWorking: boolean): HostWait => ({ gapMs, kind: 'busy', erdStudioWorking });
const idle = (gapMs: number): HostWait => ({ gapMs, kind: 'idle', erdStudioWorking: false });

describe('hostWaitFeature: the ranges', () => {
  it('a busy gap is 1–5 s, over 5 to 30 s, over 30 s to 2 min or over 2 min, upper edges included', () => {
    const ms = [999, 1000, 5000, 5001, 30_000, 30_001, 120_000, 120_001, 3_600_000];
    expect(ms.map((m) => hostWaitFeature(busy(m, true)))).toEqual([
      undefined, 'hostBusyErd1to5s', 'hostBusyErd1to5s', 'hostBusyErd5to30s', 'hostBusyErd5to30s',
      'hostBusyErd30to120s', 'hostBusyErd30to120s', 'hostBusyErdOver120s', 'hostBusyErdOver120s',
    ]);
    expect(ms.map((m) => hostWaitFeature(busy(m, false)))).toEqual([
      undefined, 'hostBusyOther1to5s', 'hostBusyOther1to5s', 'hostBusyOther5to30s', 'hostBusyOther5to30s',
      'hostBusyOther30to120s', 'hostBusyOther30to120s', 'hostBusyOtherOver120s', 'hostBusyOtherOver120s',
    ]);
  });

  it('an idle gap of 1 s to 2 min is hostStarved, whatever ERD Studio was doing; a longer one (sleep) counts nothing', () => {
    expect([999, 1000, 60_000, 120_000, 120_001, 8 * 3_600_000].map((m) => hostWaitFeature(idle(m)))).toEqual([
      undefined, 'hostStarved', 'hostStarved', 'hostStarved', undefined, undefined,
    ]);
    expect(hostWaitFeature({ gapMs: 2000, kind: 'idle', erdStudioWorking: true })).toBe('hostStarved');
  });

  it('a value that is not a finite number, or an unknown kind, counts nothing', () => {
    for (const gapMs of [Number.NaN, Number.POSITIVE_INFINITY, -5000]) expect(hostWaitFeature(busy(gapMs, true))).toBeUndefined();
    expect(hostWaitFeature({ gapMs: 2000, kind: 'asleep' as 'idle', erdStudioWorking: false })).toBeUndefined();
  });
});

describe('hostHeldFeature: what held it (#450)', () => {
  it('one key per ERD Studio hold over 5 s, and none for a shorter, a starved or another extension\'s', () => {
    for (const [heldBy, key] of Object.entries(HOST_HELD_FEATURES)) {
      expect(hostHeldFeature({ ...busy(5001, true), heldBy: heldBy as keyof typeof HOST_HELD_FEATURES })).toBe(key);
    }
    expect(hostHeldFeature({ ...busy(5000, true), heldBy: 'open' })).toBeUndefined();
    expect(hostHeldFeature({ ...idle(9000), erdStudioWorking: true, heldBy: 'open' })).toBeUndefined();
    expect(hostHeldFeature(busy(9000, false))).toBeUndefined();
    expect(hostHeldFeature({ ...busy(9000, true), heldBy: 'toString' as 'open' })).toBeUndefined();
    expect(hostHeldFeature({ ...busy(Number.NaN, true), heldBy: 'open' })).toBeUndefined();
  });
});

describe('the keys on both sides of the contract', () => {
  it('FEATURES and the Worker list hold the nine keys after dbtLookLongerFound, in order', () => {
    const after = FEATURES.indexOf('dbtLookLongerFound') + 1;
    expect(FEATURES.slice(after, after + HOST_WAIT_FEATURES.length)).toEqual([...HOST_WAIT_FEATURES]);
    const worker = fs.readFileSync(path.join(REPO_ROOT, 'telemetry/src/index.js'), 'utf8');
    const block = worker.slice(worker.indexOf("'dbtLookLongerFound',"), worker.indexOf('];', worker.indexOf("'dbtLookLongerFound',")));
    expect([...block.matchAll(/'(host\w+)'/g)].map((m) => m[1])).toEqual([...HOST_WAIT_FEATURES, ...Object.values(HOST_HELD_FEATURES)]);
    const held = FEATURES.indexOf('drawNoModelsCatalogHasColumns') + 1;
    expect(FEATURES.slice(held, held + Object.values(HOST_HELD_FEATURES).length)).toEqual(Object.values(HOST_HELD_FEATURES));
  });

  it('an oversized day keeps them', () => {
    const all = Object.fromEntries(FEATURES.map((f) => [f, 1]));
    const s = { ...emptyCounters('2026-12-02'), features: all, errors: { webviewNoReadyCanvas: 1 } };
    const env = { installId: '3b241101-e2bb-4255-8caf-4136c566a962', extVersion: '2.0.15', vscodeVersion: '1.104.2', platform: 'win32', firstSeenDay: '2026-09-01' };
    const body = provisionalBody(buildHeartbeat(s, env));
    expect(heartbeatBytes(body)).toBeGreaterThan(HEARTBEAT_SOFT_LIMIT);
    const trimmed = trimHeartbeat(body);
    expect(heartbeatBytes(trimmed)).toBeLessThanOrEqual(HEARTBEAT_SOFT_LIMIT);
    for (const key of [...HOST_WAIT_FEATURES, ...Object.values(HOST_HELD_FEATURES)]) expect(trimmed.features[key], key).toBe(1);
  });
});

const mock = vscode as unknown as {
  _resetMockConfiguration: () => void;
  _setMockTelemetryEnabled: (enabled: boolean) => void;
  createMockExtensionContext: (options: { storageRoot: string; extensionRoot: string; packageJSON?: unknown }) => vscode.ExtensionContext;
};

describe('telemetry.hostWait', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let service: TelemetryService | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'));
    fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    mock._resetMockConfiguration();
    mock._setMockTelemetryEnabled(true);
    const root = path.join(os.tmpdir(), 'erd-host-wait-telemetry-test');
    fs.mkdirSync(root, { recursive: true });
    const context = mock.createMockExtensionContext({ storageRoot: root, extensionRoot: root, packageJSON: { version: '2.0.15' } });
    void context.globalState.update('erdStudio.telemetry.firstSeenDay', '2026-12-02');
    service = new TelemetryService(context);
    service.start();
  });
  afterEach(() => {
    service?.dispose();
    service = undefined;
    setTelemetryEndpointForTests(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  async function sent(): Promise<HeartbeatBody> {
    vi.setSystemTime(new Date('2026-12-03T00:30:00Z'));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    return JSON.parse(init.body as string) as HeartbeatBody;
  }

  it('counts each gap under its range, off the onboarding trail, and nothing else about it', async () => {
    telemetry.activation('project_found', true, 1);
    telemetry.hostWait(busy(2000, true));
    telemetry.hostWait(busy(3000, true));
    telemetry.hostWait({ ...busy(45_000, true), heldBy: 'selectors' });
    telemetry.hostWait(busy(1500, false));
    telemetry.hostWait(idle(10_000));
    telemetry.hostWait(idle(3_600_000));
    telemetry.hostWait(busy(500, true));
    const body = await sent();
    const keys = Object.fromEntries(Object.entries(body.features).filter(([k]) => k.startsWith('host')));
    expect(keys).toEqual({ hostBusyErd1to5s: 2, hostBusyErd30to120s: 1, hostBusyOther1to5s: 1, hostStarved: 1, hostHeldBySelectors: 1 });
    expect(body.trail?.map(([event]) => event)).toEqual(['windowOpened']);
    const json = JSON.stringify(body);
    for (const leak of ['45000', '3600000', 'cpu', 'span']) expect(json).not.toContain(leak);
  });

  it('records nothing while telemetry is off', () => {
    mock._setMockTelemetryEnabled(false);
    telemetry.hostWait(busy(45_000, true));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('the monitor\'s onBlock reaches it with the shape extension.ts passes', async () => {
    let clock = 0;
    let tick: () => void = () => {};
    const logger = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {}, trace: () => {} } as unknown as Logger;
    const monitor = startHostLagMonitor({
      logger,
      now: () => clock,
      cpuMs: () => clock,
      onBlock: (block: HostBlock) => telemetry.hostWait(block),
      setInterval: (fn) => { tick = fn; return {}; },
      clearInterval: () => {},
    });
    telemetry.activation('project_found', true, 1);
    clock += 250 + 40_000;
    tick();
    monitor.dispose();
    const body = await sent();
    expect(body.features.hostBusyOther30to120s).toBe(1);
  });
});
