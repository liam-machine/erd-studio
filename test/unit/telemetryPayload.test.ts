/**
 * telemetryPayload — the pure half of usage telemetry.
 *
 * The heartbeat body is a contract with the Worker in `telemetry/`, so the
 * shape is pinned key for key. The last suite is the privacy guarantee: every
 * recorder is fed the kind of strings a real project is full of (model,
 * domain and column names, absolute paths, error text) wherever TypeScript
 * would let a careless caller put them, and none of it may reach the JSON.
 */

import * as fs from 'fs';
import * as path from 'path';

import { describe, expect, it } from 'vitest';

import { NO_CREDS_ADAPTER_FEATURES, THROWAWAY_ADAPTERS } from '../../src/services/dbtAdapters';
import { DBT_PARSE_FAILURE_FEATURES } from '../../src/services/dbtFailure';

import {
  ASSISTANTS,
  ERROR_CODES,
  saveFailureCode,
  saveFailureCodes,
  subjectAreaLoadErrorCode,
  FEATURES,
  HARNESSES,
  HOSTS,
  PHYSICAL_TOOLS,
  PLATFORMS,
  REMOTES,
  RETENTION_WINDOW_DAYS,
  firstCanvasBucket,
  hostBucket,
  layoutFeature,
  recentDaysBucket,
  recentDaysCount,
  recordAssistants,
  recordHarnesses,
  recordPhysicalTooling,
  rememberDay,
  remoteBucket,
  stampEnv,
  MAX_ACTIVATIONS,
  MAX_CANVAS_OPENS,
  MAX_COUNTER,
  buildHeartbeat,
  daysBetween,
  subjectAreaCountBucket,
  emptyCounters,
  extVersion,
  heartbeatDue,
  tableCountBucket,
  tableFileErrorCode,
  nextDay,
  osBucket,
  recordActivation,
  recordCanvasOpen,
  recordCatalog,
  recordError,
  recordFeature,
  recordFeatureOnce,
  recordManifest,
  recordStage,
  tenureBucket,
  utcDay,
  vscodeMajor,
  type DailyCounters,
  type HeartbeatEnv,
  type TelemetryErrorCode,
  type TelemetryFeature,
} from '../../src/services/telemetryPayload';

const ENV: HeartbeatEnv = {
  installId: '3b241101-e2bb-4255-8caf-4136c566a962',
  extVersion: '1.4.0',
  vscodeVersion: '1.104.2',
  platform: 'darwin',
  firstSeenDay: '2026-09-01',
};

function repeat(state: DailyCounters, n: number, fn: (s: DailyCounters) => DailyCounters): DailyCounters {
  for (let i = 0; i < n; i++) state = fn(state);
  return state;
}

describe('buckets', () => {
  it('buckets tenure', () => {
    expect([0, 1, 7, 8, 30, 31, 90, 91, 400].map(tenureBucket)).toEqual(
      ['0', '1-7', '1-7', '8-30', '8-30', '31-90', '31-90', '90+', '90+'],
    );
  });

  it('buckets domain counts', () => {
    expect([0, 1, 3, 4, 10, 11, 500].map(subjectAreaCountBucket)).toEqual(['0', '1-3', '1-3', '4-10', '4-10', '10+', '10+']);
  });

  it('buckets model counts', () => {
    expect([0, 1, 10, 11, 50, 51, 900].map(tableCountBucket)).toEqual(['none', '1-10', '1-10', '11-50', '11-50', '51+', '51+']);
  });

  it('reduces versions and platforms to the allowed shapes', () => {
    expect(vscodeMajor('1.104.2')).toBe('1.104');
    expect(vscodeMajor('1.85.0-insider')).toBe('1.85');
    expect(vscodeMajor('garbage')).toBe('0.0');
    expect(extVersion('1.4.0-beta.1')).toBe('1.4.0');
    expect(extVersion('dev')).toBe('0.0.0');
    expect(['darwin', 'win32', 'linux', 'freebsd', 'aix'].map(osBucket)).toEqual(['darwin', 'win32', 'linux', 'other', 'other']);
  });

  it('counts whole UTC days', () => {
    expect(utcDay(new Date('2026-09-25T23:59:59Z'))).toBe('2026-09-25');
    expect(daysBetween('2026-09-24', '2026-09-25')).toBe(1);
    expect(daysBetween('2026-02-27', '2026-03-01')).toBe(2);
    expect(daysBetween('2026-09-25', '2026-09-24')).toBe(-1);
  });
});

describe('reducers', () => {
  it('caps every counter', () => {
    let s = emptyCounters('2026-09-24');
    s = repeat(s, 80, x => recordActivation(x, { outcome: 'project_found', hasSemanticDir: true, domainCount: 2 }));
    s = repeat(s, 300, x => recordCanvasOpen(x, { stage: 'logical', format: 'v5', modelCount: 3 }));
    s = repeat(s, 250, x => recordFeature(x, 'addModel'));
    s = repeat(s, 250, x => recordError(x, 'domainLoad'));
    expect(s.activations).toBe(MAX_ACTIVATIONS);
    expect(s.canvasOpens).toBe(MAX_CANVAS_OPENS);
    expect(s.features.addModel).toBe(MAX_COUNTER);
    expect(s.errors.domainLoad).toBe(MAX_COUNTER);
  });

  it('keeps the largest model bucket and each stage and format once', () => {
    let s = emptyCounters('2026-09-24');
    s = recordCanvasOpen(s, { stage: 'logical', format: 'v5', modelCount: 60 });
    s = recordCanvasOpen(s, { stage: 'logical', format: 'v4', modelCount: 4 });
    s = recordStage(s, 'physical');
    s = recordStage(s, 'physical');
    expect(s.modelCount).toBe('51+');
    expect(s.stages).toEqual(['logical', 'physical']);
    expect(s.schemaFormats).toEqual(['v5', 'v4']);
  });

  it('never mutates its input', () => {
    const s = emptyCounters('2026-09-24');
    const frozen = JSON.stringify(s);
    recordFeature(s, 'compare');
    recordCanvasOpen(s, { stage: 'physical', format: 'v5', modelCount: 5 });
    expect(JSON.stringify(s)).toBe(frozen);
  });

  it('carries only the project facts into the next day', () => {
    let s = recordActivation(emptyCounters('2026-09-24'), { outcome: 'project_found', hasSemanticDir: true, domainCount: 5 });
    s = recordFeature(recordManifest(recordCatalog(s, true), 'ok'), 'syncPlan');
    const next = nextDay(s, '2026-09-25');
    expect(next).toEqual({
      ...emptyCounters('2026-09-25'),
      activation: 'project_found',
      hasSemanticDir: true,
      domainCount: '4-10',
    });
  });
});

describe('heartbeatDue', () => {
  const active = recordActivation(emptyCounters('2026-09-24'), { outcome: 'no_project', hasSemanticDir: false, domainCount: 0 });

  it('is due the day after an active day', () => {
    expect(heartbeatDue(active, '2026-09-25')).toBe(true);
  });

  it('is not due on the same day, for a future day, or past the Worker window', () => {
    expect(heartbeatDue(active, '2026-09-24')).toBe(false);
    expect(heartbeatDue(active, '2026-09-23')).toBe(false);
    expect(heartbeatDue(active, '2026-10-01')).toBe(true);
    expect(heartbeatDue(active, '2026-10-02')).toBe(false);
  });

  it('is not due for an idle carried-over day', () => {
    expect(heartbeatDue(nextDay(active, '2026-09-25'), '2026-09-26')).toBe(false);
    expect(heartbeatDue(recordFeature(nextDay(active, '2026-09-25'), 'compare'), '2026-09-26')).toBe(true);
  });
});

describe('buildHeartbeat', () => {
  it('produces exactly the contract body', () => {
    let s = emptyCounters('2026-09-24');
    s = recordActivation(s, { outcome: 'project_found', hasSemanticDir: true, domainCount: 7 });
    s = recordCanvasOpen(s, { stage: 'logical', format: 'v5', modelCount: 12 });
    s = recordStage(s, 'physical');
    s = recordManifest(s, 'stale');
    s = recordCatalog(s, true);
    s = recordFeature(recordFeature(s, 'compare'), 'compare');
    s = recordError(s, 'manifestMalformed');

    expect(buildHeartbeat(s, ENV)).toStrictEqual({
      v: 1,
      installId: ENV.installId,
      day: '2026-09-24',
      extVersion: '1.4.0',
      vscodeMajor: '1.104',
      os: 'darwin',
      tenure: '8-30',
      activation: 'project_found',
      hasSemanticDir: true,
      domainCount: '4-10',
      activations: 1,
      canvasOpens: 1,
      stages: ['logical', 'physical'],
      schemaFormats: ['v5'],
      modelCount: '11-50',
      manifest: 'stale',
      catalog: true,
      features: { compare: 2 },
      errors: { manifestMalformed: 1 },
      host: 'other',
      remote: 'local',
      dev: false,
      assistants: [],
      harnesses: [],
      activeDays28: '0',
      canvasDays28: '0',
      firstCanvas: 'never',
    });
  });

  it('sends the stamped environment, detected assistants, harnesses and retention buckets', () => {
    let s = emptyCounters('2026-09-24');
    s = recordActivation(s, { outcome: 'project_found', hasSemanticDir: true, domainCount: 2 });
    s = stampEnv(s, { extVersion: '1.6.3', vscodeVersion: '1.105.0', host: 'cursor', remote: 'wsl', dev: false });
    s = recordAssistants(s, ['gemini', 'claude']);
    s = recordHarnesses(s, ['agents']);
    const body = buildHeartbeat(s, {
      ...ENV,
      // Running a newer build when the heartbeat goes out: the day keeps the version that counted it.
      extVersion: '1.7.0',
      vscodeVersion: '1.106.1',
      host: 'vscode',
      activeDays: ['2026-08-20', '2026-09-10', '2026-09-20', '2026-09-24', '2026-09-25'],
      canvasDays: ['2026-09-24'],
      firstCanvasDay: '2026-09-24',
    });
    expect(body).toMatchObject({
      extVersion: '1.6.3',
      vscodeMajor: '1.105',
      host: 'cursor',
      remote: 'wsl',
      dev: false,
      assistants: ['claude', 'gemini'],
      harnesses: ['agents'],
      // 08-20 is outside the 28 days ending 09-24, and 09-25 is after it.
      activeDays28: '2-3',
      canvasDays28: '1',
      firstCanvas: '8-30',
    });
  });

  it('omits zero counts and drops any key outside the allowlists', () => {
    const s = {
      ...emptyCounters('2026-09-24'),
      activation: 'no_project' as const,
      features: { addModel: 0, compare: 3, dim_customer: 9 } as Record<string, number>,
      errors: { other: 1, '/Users/jane/secret.json': 4 } as Record<string, number>,
      domainName: 'customer-360',
    } as unknown as DailyCounters;
    const body = buildHeartbeat(s, ENV);
    expect(body.features).toEqual({ compare: 3 });
    expect(body.errors).toEqual({ other: 1 });
    expect(Object.keys(body)).not.toContain('domainName');
  });

  it('coerces corrupt stored values back into the allowed set', () => {
    const s = {
      ...emptyCounters('2026-09-24'),
      activation: 'project_found',
      domainCount: 'lots',
      modelCount: 42,
      manifest: 'broken',
      activations: 1e9,
      canvasOpens: -3,
      stages: ['logical', 'gold'],
      schemaFormats: ['v3'],
    } as unknown as DailyCounters;
    const body = buildHeartbeat(s, ENV);
    expect(body).toMatchObject({
      domainCount: '0',
      modelCount: 'none',
      manifest: 'unknown',
      activations: MAX_ACTIVATIONS,
      canvasOpens: 0,
      stages: ['logical'],
      schemaFormats: [],
    });
  });

  it('stays under the Worker\'s body limit with every counter and list set', () => {
    // The Worker 413s anything larger, so a heartbeat over it would be lost whole.
    const worker = fs.readFileSync(path.join(__dirname, '../../telemetry/src/index.js'), 'utf8');
    const limit = Number(/const MAX_BODY_BYTES = (\d+);/.exec(worker)?.[1]);
    expect(limit).toBeGreaterThan(0);
    let s = recordActivation(emptyCounters('2026-09-24'), { outcome: 'project_found', hasSemanticDir: true, domainCount: 99 });
    for (const f of FEATURES) s = repeat(s, 150, x => recordFeature(x, f));
    for (const e of ERROR_CODES) s = repeat(s, 150, x => recordError(x, e));
    s = recordHarnesses(recordAssistants(s, ASSISTANTS), HARNESSES);
    s = recordPhysicalTooling(s, { tools: PHYSICAL_TOOLS, platforms: PLATFORMS });
    s = stampEnv(s, { extVersion: '10.10.10', vscodeVersion: '1.999.9', host: 'vscodeInsiders', remote: 'codespaces', dev: true });
    expect(new TextEncoder().encode(JSON.stringify(buildHeartbeat(s, ENV))).byteLength).toBeLessThan(limit);
  });
});

describe('nothing identifying reaches the heartbeat', () => {
  const SECRETS = [
    'dim_customer',
    'fct_order_line',
    'customer-360',
    'gold/commercial',
    'customer_id',
    'lifetime_value_aud',
    '/Users/jane.doe/work/acme-dbt/.erd-studio/gold/commercial.json',
    'C:\\Users\\jane\\acme\\target\\manifest.json',
    'manifest.json not found at /home/jane/acme/target',
    'jane.doe@acme.com.au',
  ];

  it('drops every string fed through every recorder', () => {
    let s = emptyCounters('2026-09-24');
    for (const secret of SECRETS) {
      const sneak = secret as never;
      s = recordActivation(s, { outcome: sneak, hasSemanticDir: sneak, domainCount: sneak });
      s = recordCanvasOpen(s, { stage: sneak, format: sneak, modelCount: sneak });
      s = recordStage(s, sneak);
      s = recordManifest(s, sneak);
      s = recordCatalog(s, sneak);
      s = recordFeature(s, sneak as TelemetryFeature);
      s = recordError(s, sneak as TelemetryErrorCode);
      s = recordAssistants(s, [sneak]);
      s = recordHarnesses(s, [sneak]);
      s = recordPhysicalTooling(s, { tools: [sneak], platforms: [sneak] });
      s = stampEnv(s, { extVersion: secret, vscodeVersion: secret, host: hostBucket(secret), remote: remoteBucket(secret, false), dev: false });
    }
    // Stored state must also survive an env that carries junk around the id.
    const json = JSON.stringify(buildHeartbeat(s, { ...ENV, extVersion: `1.4.0 ${SECRETS[6]}`, vscodeVersion: `1.104 ${SECRETS[0]}` }));
    for (const secret of SECRETS) {
      expect(json).not.toContain(secret);
    }
    expect(json).not.toContain('jane');
    expect(json).not.toContain('acme');
  });
});

describe('allowlists agree with the Worker', () => {
  // The Worker drops any `features` / `errors` key it does not list, so a key
  // added on one side only would be counted here and silently lost there.
  const worker = fs.readFileSync(path.join(__dirname, '../../telemetry/src/index.js'), 'utf8');
  const workerList = (name: string): string[] => {
    const match = worker.match(new RegExp(`const ${name} = \\[([^\\]]*)\\]`));
    expect(match, `${name} not found in telemetry/src/index.js`).not.toBeNull();
    return [...match![1].matchAll(/'([A-Za-z0-9]+)'/g)].map(m => m[1]);
  };

  it('FEATURES matches the Worker key for key, in order', () => {
    expect(workerList('FEATURES')).toEqual([...FEATURES]);
  });

  it('ERROR_CODES matches the Worker key for key, in order', () => {
    expect(workerList('ERROR_CODES')).toEqual([...ERROR_CODES]);
  });

  it('the host, remote, assistant and harness values match the Worker', () => {
    const workerSet = (name: string): string[] => {
      const match = worker.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]`));
      expect(match, `${name} not found in telemetry/src/index.js`).not.toBeNull();
      return [...match![1].matchAll(/'([A-Za-z0-9-+]+)'/g)].map(m => m[1]);
    };
    expect(workerSet('HOST_VALUES')).toEqual([...HOSTS]);
    expect(workerSet('REMOTE_VALUES')).toEqual([...REMOTES]);
    expect(workerSet('RECENT_DAYS_VALUES')).toEqual(['0', '1', '2-3', '4-7', '8-14', '15-28']);
    expect(workerSet('FIRST_CANVAS_VALUES')).toEqual(['never', '0', '1-7', '8-30', '31-90', '90+']);
    expect(workerList('ASSISTANTS')).toEqual([...ASSISTANTS]);
    expect(workerList('HARNESSES')).toEqual([...HARNESSES]);
    expect(workerList('PHYSICAL_TOOLS')).toEqual([...PHYSICAL_TOOLS]);
    expect(workerList('PLATFORMS')).toEqual([...PLATFORMS]);
  });

  it('counts the onboarding flows', () => {
    let s = emptyCounters('2026-09-24');
    s = recordFeature(s, 'drawFromDbt');
    s = recordFeature(s, 'addFromDbt');
    s = recordFeature(s, 'addFromDbt');
    s = recordFeature(s, 'emptyCanvas');
    expect(buildHeartbeat(s, ENV).features).toEqual({ drawFromDbt: 1, addFromDbt: 2, emptyCanvas: 1 });
  });

  it('counts the getting-started funnel and its failures in separate lists', () => {
    let s = emptyCounters('2026-09-24');
    s = recordFeature(s, 'drawStarted');
    s = recordFeature(s, 'drawCancelScope');
    s = recordFeature(s, 'setupHelperCancelled');
    s = recordError(s, 'layoutFailed');
    s = recordError(s, 'firstLayoutFailed');
    s = recordError(s, 'launcherRuntimeUnverified');
    const body = buildHeartbeat(s, ENV);
    expect(body.features).toEqual({ drawStarted: 1, drawCancelScope: 1, setupHelperCancelled: 1 });
    expect(body.errors).toEqual({ layoutFailed: 1, firstLayoutFailed: 1, launcherRuntimeUnverified: 1 });
  });

  it('keeps user cancels out of the error codes, so an error always means something broke', () => {
    for (const code of ERROR_CODES) expect(code).not.toMatch(/Cancel|NoModels|NotFound|NoGit/);
    // `layoutFailed` predates the split and stays a feature too (the layout-time bucket).
    expect(FEATURES.filter(f => /Failed$/.test(f))).toEqual(['layoutFailed']);
  });

  it('keeps the relationship states with the features and the invariant checks with the errors', () => {
    // A state of the user's files is not something of ours that broke; a write
    // that breaks an invariant is.
    expect(ERROR_CODES.filter(e => e.startsWith('relState'))).toEqual([]);
    expect(FEATURES.filter(f => f.startsWith('relInv'))).toEqual([]);
    expect(ERROR_CODES.filter(e => e.startsWith('relInv'))).toHaveLength(11);
    expect(FEATURES.filter(f => f.startsWith('relState'))).toHaveLength(8);
  });

  it('appends the relationship keys after every existing one, so no index moves', () => {
    expect(FEATURES.indexOf('relDragTurned')).toBe(FEATURES.indexOf('relMoveLeftover') + 1);
    expect(FEATURES.indexOf('exportMermaid')).toBe(FEATURES.indexOf('relStateDomainCopy') + 1);
    expect(ERROR_CODES.indexOf('relWriteFailed')).toBe(ERROR_CODES.indexOf('saveFailed') + 1);
    expect(ERROR_CODES.indexOf('exportFailed')).toBe(ERROR_CODES.indexOf('relInvCheckFailed') + 1);
  });

  it('appends the Export Diagram keys at the very end: completions, the cancel and the empty project as features, a failure as an error', () => {
    expect(FEATURES.indexOf('exportNoDiagrams')).toBe(FEATURES.indexOf('exportMermaid') + 3);
    expect(FEATURES.indexOf('exportDbmlRich')).toBe(FEATURES.indexOf('exportNoDiagrams') + 1);
    expect(ERROR_CODES.indexOf('domainLoadEmpty')).toBe(ERROR_CODES.indexOf('exportFailed') + 1);
    let s = emptyCounters('2026-10-09');
    s = recordFeature(s, 'exportMermaid');
    s = recordFeature(s, 'exportDbml');
    s = recordFeature(s, 'exportCancelled');
    s = recordFeature(s, 'exportNoDiagrams');
    s = recordError(s, 'exportFailed');
    const body = buildHeartbeat(s, ENV);
    expect(body.features).toEqual({ exportMermaid: 1, exportDbml: 1, exportCancelled: 1, exportNoDiagrams: 1 });
    expect(body.errors).toEqual({ exportFailed: 1 });
  });

  it('appends the domain-file split after domainLoadEmpty, as errors beside domainLoad', () => {
    expect(ERROR_CODES.indexOf('domainLoadConflict')).toBe(ERROR_CODES.indexOf('domainLoadEmpty') + 1);
    expect(ERROR_CODES.indexOf('saveFailedRefused')).toBe(ERROR_CODES.indexOf('domainLoadConflict') + 1);
    let s = emptyCounters('2026-10-19');
    s = recordError(s, 'domainLoad');
    s = recordError(s, 'domainLoadEmpty');
    s = recordError(s, 'domainLoad');
    s = recordError(s, 'domainLoadConflict');
    expect(buildHeartbeat(s, ENV).errors).toEqual({ domainLoad: 2, domainLoadEmpty: 1, domainLoadConflict: 1 });
  });

  it('appends the DBML round-trip keys at the very end: exports, imports and a cancel as features, a failed import as an error', () => {
    const at = FEATURES.indexOf('exportDbmlRich');
    expect(FEATURES.slice(at, at + 6)).toEqual(['exportDbmlRich', 'exportAll', 'importDbml', 'importDbmlLayout', 'importDbmlCancelled', 'importDbmlInvalid']);
    expect(ERROR_CODES.indexOf('importDbmlFailed')).toBe(ERROR_CODES.indexOf('saveFailedUndoRedo') + 1);
    let s = emptyCounters('2026-10-26');
    s = recordFeature(s, 'exportDbmlRich');
    s = recordFeature(s, 'importDbml');
    s = recordFeature(s, 'importDbmlInvalid');
    s = recordError(s, 'importDbmlFailed');
    const body = buildHeartbeat(s, ENV);
    expect(body.features).toEqual({ exportDbmlRich: 1, importDbml: 1, importDbmlInvalid: 1 });
    expect(body.errors).toEqual({ importDbmlFailed: 1 });
  });

  it('appends the logical-only keys at the very end, after the DBML round trip: presence once a day, starts counted', () => {
    const at = FEATURES.indexOf('logicalOnlyProject');
    expect(FEATURES.slice(at, at + 3)).toEqual(['logicalOnlyProject', 'exampleDiagram', 'blankDiagram']);
    expect(FEATURES.indexOf('logicalOnlyProject')).toBe(FEATURES.indexOf('importDbmlInvalid') + 1);
    let s = emptyCounters('2026-10-27');
    s = recordFeatureOnce(s, 'logicalOnlyProject');
    s = recordFeatureOnce(s, 'logicalOnlyProject');
    s = recordFeature(s, 'exampleDiagram');
    s = recordFeature(s, 'blankDiagram');
    s = recordFeature(s, 'blankDiagram');
    expect(buildHeartbeat(s, ENV).features).toEqual({ logicalOnlyProject: 1, exampleDiagram: 1, blankDiagram: 2 });
  });

  it('appends the native DBML storage keys after the logical-only ones: features and errors', () => {
    const at = FEATURES.indexOf('dbmlProject');
    expect(FEATURES.slice(at, at + 8)).toEqual([
      'dbmlProject', 'convertToDbml', 'convertToDbmlOffered', 'convertToDbmlDeclined', 'convertToDbmlNotNow',
      'convertToDbmlCancelled', 'convertToDbmlRefused', 'dbmlForeignFormatWarned',
    ]);
    expect(FEATURES.indexOf('dbmlProject')).toBe(FEATURES.indexOf('blankDiagram') + 1);
    const errAt = ERROR_CODES.indexOf('modelFileDbmlSyntax');
    expect(ERROR_CODES.slice(errAt, errAt + 5)).toEqual([
      'modelFileDbmlSyntax', 'modelFileDbmlInvalid', 'modelFileDbmlStructure', 'domainLoadDbml', 'convertToDbmlFailed',
    ]);
    expect(ERROR_CODES.indexOf('modelFileDbmlSyntax')).toBe(ERROR_CODES.indexOf('importDbmlFailed') + 1);
    expect(tableFileErrorCode('dbmlSyntax')).toBe('modelFileDbmlSyntax');
    expect(tableFileErrorCode('dbmlInvalid')).toBe('modelFileDbmlInvalid');
    expect(tableFileErrorCode('dbmlStructure')).toBe('modelFileDbmlStructure');
    expect(subjectAreaLoadErrorCode('dbml')).toBe('domainLoadDbml');
    let s = emptyCounters('2026-10-28');
    s = recordFeatureOnce(s, 'dbmlProject');
    s = recordFeatureOnce(s, 'dbmlProject');
    s = recordFeature(s, 'convertToDbmlOffered');
    s = recordFeature(s, 'convertToDbmlRefused');
    s = recordError(s, 'modelFileParse');
    s = recordError(s, tableFileErrorCode('dbmlInvalid'));
    s = recordError(s, 'domainLoad');
    s = recordError(s, subjectAreaLoadErrorCode('dbml'));
    const body = buildHeartbeat(s, ENV);
    expect(body.features).toEqual({ dbmlProject: 1, convertToDbmlOffered: 1, convertToDbmlRefused: 1 });
    expect(body.errors).toEqual({ modelFileParse: 1, modelFileDbmlInvalid: 1, domainLoad: 1, domainLoadDbml: 1 });
  });

  it('appends the saveFailed split as one run after domainLoadConflict, as errors beside saveFailed', () => {
    const at = ERROR_CODES.indexOf('saveFailedRefused');
    expect(ERROR_CODES.slice(at, at + 6)).toEqual([
      'saveFailedRefused', 'saveFailedThrew', 'saveFailedModelFile', 'saveFailedRename', 'saveFailedReopen', 'saveFailedUndoRedo',
    ]);
    expect(saveFailureCode('refused')).toBe('saveFailedRefused');
    expect(saveFailureCode('threw')).toBe('saveFailedThrew');
    expect(saveFailureCode('reopenFailed')).toBe('saveFailedReopen');
    let s = emptyCounters('2026-10-26');
    s = recordError(s, 'saveFailed');
    s = recordError(s, saveFailureCode('refused'));
    s = recordError(s, 'saveFailedModelFile');
    s = recordError(s, 'saveFailed');
    s = recordError(s, saveFailureCode('threw'));
    s = recordError(s, 'saveFailedRename');
    expect(buildHeartbeat(s, ENV).errors).toEqual({
      saveFailed: 2, saveFailedRefused: 1, saveFailedThrew: 1, saveFailedModelFile: 1, saveFailedRename: 1,
    });
  });

  it('saveFailureCodes lists the total, each distinct reason once, then where', () => {
    expect(saveFailureCodes([])).toEqual(['saveFailed']);
    expect(saveFailureCodes(['refused', 'refused', 'reopenFailed'], { modelFile: true })).toEqual([
      'saveFailed', 'saveFailedRefused', 'saveFailedReopen', 'saveFailedModelFile',
    ]);
    expect(saveFailureCodes(['threw'], { rename: true })).toEqual(['saveFailed', 'saveFailedThrew', 'saveFailedRename']);
    expect(saveFailureCodes(new Set(['refused'] as const), { undoRedo: true })).toEqual([
      'saveFailed', 'saveFailedRefused', 'saveFailedUndoRedo',
    ]);
  });

  it('appends the start-screen keys at the very end, after the native DBML ones: features and errors', () => {
    const at = FEATURES.indexOf('welcomeBlank');
    expect(at).toBe(FEATURES.indexOf('dbmlForeignFormatWarned') + 1);
    expect(FEATURES.slice(at, FEATURES.indexOf('exampleDiagramShown') + 1)).toEqual([
      'welcomeBlank', 'welcomeImport', 'welcomeExample', 'welcomeConvert',
      'walkthroughBlank', 'walkthroughImport', 'walkthroughExample', 'walkthroughConvert', 'walkthroughDrawFromDbt',
      'sidebarBlank', 'sidebarImport', 'sidebarExample', 'sidebarConvert', 'sidebarDrawFromDbt',
      'sidebarStartShown', 'welcomeLeftNoChoice', 'blankDiagramCancelled',
      'exampleOpened', 'exampleReopened', 'exampleCancelled',
      'exampleEnterpriseWarehouse', 'exampleMedallion', 'exampleDbtProjectLayers', 'exampleKimballBusMatrix',
      'exampleDataVault', 'exampleGitlabStyle', 'exampleBigqueryVersioned', 'exampleDataMesh',
      'exampleDiagramShown',
    ]);
    expect(ERROR_CODES.indexOf('exampleWriteFailed')).toBe(ERROR_CODES.indexOf('convertToDbmlFailed') + 1);
  });

  it('appends the import-source and first-run keys at the very end, after the start-screen ones: features and errors', () => {
    const at = FEATURES.indexOf('importPickDbml');
    expect(at).toBe(FEATURES.indexOf('exampleDiagramShown') + 1);
    expect(FEATURES.slice(at, FEATURES.indexOf('walkthroughWaited') + 1)).toEqual([
      'importPickDbml', 'importPickSqlDdl', 'importPickSemanticModel', 'importPickCancelled',
      'importSqlDdl', 'importSqlDdlCancelled', 'importSqlDdlInvalid',
      'importSqlDialectPostgres', 'importSqlDialectMysql', 'importSqlDialectSqlserver', 'importSqlDialectSnowflake', 'importSqlDialectDatabricks',
      'importSemanticModel', 'importSemanticModelCancelled', 'importSemanticModelInvalid',
      'firstRun', 'firstRunHasDiagrams', 'diagramsNudgeShown', 'diagramsNudgeOpened', 'walkthroughWaited',
    ]);
    expect(ERROR_CODES.slice(ERROR_CODES.indexOf('exampleWriteFailed'), ERROR_CODES.indexOf('importSemanticModelFailed') + 1)).toEqual([
      'exampleWriteFailed', 'importSqlDdlFailed', 'importSemanticModelFailed',
    ]);
  });

  it('appends the start-suggestion keys at the very end, after the first-run ones', () => {
    const at = FEATURES.indexOf('welcomeImportSemanticModel');
    expect(at).toBe(FEATURES.indexOf('walkthroughWaited') + 1);
    expect(FEATURES.slice(at, FEATURES.indexOf('importReviewOpened') + 1)).toEqual([
      'welcomeImportSemanticModel', 'welcomeImportSqlDdl', 'welcomeImportDbmlFile',
      'walkthroughImportSemanticModel', 'walkthroughImportSqlDdl', 'walkthroughImportDbmlFile',
      'sidebarImportSemanticModel', 'sidebarImportSqlDdl', 'sidebarImportDbmlFile',
      'startSuggestedConvert', 'startSuggestedDrawFromDbt', 'startSuggestedImportSemanticModel',
      'startSuggestedImportSqlDdl', 'startSuggestedImportDbmlFile', 'startSuggestedBlank',
      'howToClipPlayed',
      // The start suggestion and the quick import, appended after them.
      'suggestPromptShown', 'suggestPromptAccepted', 'suggestPromptMore', 'suggestPromptOff', 'suggestPromptDismissed',
      'startSuggestionsOff', 'quickImport', 'quickImportChangeOptions', 'quickImportFellBack', 'importReviewOpened',
    ]);
  });

  it('appends the import guide and nothing-found keys after the start-suggestion ones', () => {
    const at = FEATURES.indexOf('importGuideOpened');
    expect(at).toBe(FEATURES.indexOf('importReviewOpened') + 1);
    expect(FEATURES.slice(at, FEATURES.indexOf('suggestPromptNothingOff') + 1)).toEqual([
      'importGuideOpened',
      'importGuideFromWelcome', 'importGuideFromWalkthrough', 'importGuideFromSidebar',
      'importGuideFromPicker', 'importGuideFromStartPick', 'importGuideFromPrompt',
      'importGuideActionFound', 'importGuideActionDbt', 'importGuideActionDatabricks', 'importGuideActionSnowflake',
      'importGuideActionPowerBi', 'importGuideActionFabric', 'importGuideActionFabricWarehouse', 'importGuideActionSqlServer',
      'importGuideActionPostgres', 'importGuideActionMysql', 'importGuideActionDbml', 'importGuideActionOtherTools',
      'importGuideActionFeedback',
      'importGuideCopied',
      'suggestPromptNothingShown', 'suggestPromptNothingNewDiagram', 'suggestPromptNothingGuide', 'suggestPromptNothingOff',
    ]);
  });

  it('appends the Draft-first keys after the nothing-found ones (which stay listed)', () => {
    const at = FEATURES.indexOf('draftShown');
    expect(at).toBe(FEATURES.indexOf('suggestPromptNothingOff') + 1);
    expect(FEATURES.slice(at, FEATURES.indexOf('activatedDbt'))).toEqual([
      'draftShown', 'draftShownAuto', 'draftExampleShown',
      'draftSourceSqlDdl', 'draftSourceSemanticModel', 'draftSourceDbml', 'draftSourceDbt',
      'draftKept', 'draftChangeOptions', 'draftDiscarded', 'draftClosed', 'draftOtherStart',
      'draftScopeChanged', 'draftDetailsOpened', 'draftRefreshed', 'draftUnavailable',
      'suggestPromptShowMe', 'importGuideFromDraft',
    ]);
    expect(ERROR_CODES.slice(ERROR_CODES.indexOf('importSemanticModelFailed') + 1, ERROR_CODES.indexOf('draftLayoutFailed') + 1)).toEqual(['draftBuildFailed', 'draftLayoutFailed']);
  });

  it('the Worker README documents the Draft-first keys: a Draft funnel row, and chose_start counts draftKept', () => {
    const readme = fs.readFileSync(path.join(__dirname, '../../telemetry/README.md'), 'utf8');
    for (const key of FEATURES.slice(FEATURES.indexOf('draftShown'))) expect(readme, key).toContain(`\`${key}\``);
    for (const code of ['draftBuildFailed', 'draftLayoutFailed']) expect(readme, code).toContain(`\`${code}\``);
    expect(readme).toMatch(/^\| Draft \|/m);
    const choseStart = readme.split('\n').find((l) => l.includes('AS chose_start'))!;
    expect(choseStart).toContain("'draftKept'");
    expect(choseStart).toContain("'suggestPromptShowMe'");
  });

  it('appends the per-window activation and unused-dbt keys at the very end, after the Draft-first ones', () => {
    const at = FEATURES.indexOf('activatedDbt');
    expect(at).toBe(FEATURES.indexOf('importGuideFromDraft') + 1);
    expect(FEATURES.slice(at, FEATURES.indexOf('dbtProjectUnused') + 1)).toEqual(['activatedDbt', 'activatedLogical', 'activatedNoFolder', 'dbtProjectUnused']);
  });

  it('appends the onboarding guide keys at the very end, after the activation ones, in their fixed order', () => {
    const at = FEATURES.indexOf('guideStarted');
    expect(at).toBe(FEATURES.indexOf('dbtProjectUnused') + 1);
    expect(FEATURES.slice(at, FEATURES.indexOf('guideLeftDraft') + 1)).toEqual([
      'guideStarted', 'guideStartedFromCommand', 'guideDraftDone', 'guideCanvasStarted', 'guideCompleted',
      'guideSkippedOnDraft', 'guideSkippedOnCanvas', 'guideStarClicked', 'guideAiHelperClicked',
      'guideStepDraftBanner', 'guideStepDraftMoreWays', 'guideStepDraftKeep',
      'guideStepCanvasTable', 'guideStepCanvasRelationship', 'guideStepCanvasToolbar', 'guideStepCanvasStages',
      'guideStepCanvasSidebar', 'guideStepCanvasFiles', 'guideStepCanvasFinish',
      'guideBack', 'guideLeftDraft',
    ]);
    // The no-longer-sent clip key stays listed (append-only).
    expect(FEATURES).toContain('howToClipPlayed');
  });

  it('appends the existing-diagrams notice\'s Show Me Around key after the guide ones', () => {
    expect(FEATURES.indexOf('diagramsNudgeShowMeAround')).toBe(FEATURES.indexOf('guideLeftDraft') + 1);
    expect(FEATURES.indexOf('draftAfterOpenFolder')).toBe(FEATURES.indexOf('diagramsNudgeShowMeAround') + 1);
  });

  it('appends the Run dbt parse outcome keys after the guide ones, in order', () => {
    const at = FEATURES.indexOf('dbtParseLaunched');
    expect(at).toBe(FEATURES.indexOf('draftAfterOpenFolder') + 1);
    expect(FEATURES.slice(at, FEATURES.indexOf('dbtCompileNoStart') + 1)).toEqual([
      'dbtParseLaunched', 'dbtParseRefresh', 'dbtParseNoDbt', 'dbtParseVenvDeclined', 'dbtParseCloudCli',
      'dbtParseBusy', 'dbtParseNoProfiles', 'dbtParseNoStart', 'dbtParseStopped', 'dbtParseExitOk',
      'dbtParseExitFail', 'dbtParseOkNoManifest',
      'dbtParseFailProfile', 'dbtParseFailTarget', 'dbtParseFailEnvVar', 'dbtParseFailAdapter',
      'dbtParseFailAdapterDeps', 'dbtParseFailDeps', 'dbtParseFailCredentials', 'dbtParseFailNoProject',
      'dbtParseFailDbtVersion', 'dbtParseFailProject', 'dbtParseFailOther',
      'dbtParseShowOutput', 'dbtParseAdapterDocs',
      'dbtParseNoCreds', 'dbtParseNoCredsAsked', 'dbtParseNoCredsUnsupported', 'dbtParseNoCredsOk', 'dbtParseNoCredsFail',
      'dbtNoCredsDuckdb', 'dbtNoCredsPostgres', 'dbtNoCredsRedshift', 'dbtNoCredsSnowflake', 'dbtNoCredsDatabricks',
      'dbtNoCredsBigquery', 'dbtNoCredsFabric', 'dbtNoCredsSqlserver', 'dbtNoCredsTrino', 'dbtNoCredsSpark',
      'dbtParseDeps', 'dbtDepsExitOk', 'dbtDepsExitFail', 'dbtParseOpenPhysical',
      'dbtCompileLaunched', 'dbtCompileNoDbt', 'dbtCompileVenvDeclined', 'dbtCompileExitOk', 'dbtCompileExitFail',
      'dbtCompileStopped', 'dbtCompileNoStart',
    ]);
    expect(ERROR_CODES.slice(ERROR_CODES.indexOf('draftLayoutFailed') + 1, ERROR_CODES.indexOf('manifestRetryFailed') + 1)).toEqual(['dbtProfileWriteFailed', 'dbtRunFailed', 'manifestRetryFailed']);
  });

  it('appends the 2.0.0 launch keys after every earlier one, so no index moves', () => {
    expect(FEATURES.indexOf('heartbeatProvisional')).toBe(FEATURES.indexOf('dbtCompileNoStart') + 1);
    expect(ERROR_CODES.indexOf('activationFailed')).toBe(ERROR_CODES.indexOf('manifestRetryFailed') + 1);
    expect(FEATURES.indexOf('crashFallbackReload')).toBe(FEATURES.indexOf('handlerFileProblem') + 1);
    // The import outcome keys follow the crash screen's, as one run (importOutcomeTelemetry.test.ts holds their order).
    expect(FEATURES.indexOf('importOutcomeSqlDdlClean')).toBe(FEATURES.indexOf('crashFallbackFeedback') + 1);
    // The automatic draft's time-limit drop is appended after them.
    expect(FEATURES.indexOf('draftDropTimeLimit')).toBe(FEATURES.indexOf('importCauseOther') + 1);
    // It closes the 2.0.0 list: what follows was appended later (the Fabric card's keys, then the
    // major update notice's, the layout fallbacks', then the start suggestion's repeat and the canvas's Convert button, #305,
    // ... then where outside changes came from, #329, then whether models are shared, #332, then how long
    // a diagram took to open, #333, then the one look at the open folder, #347, then what a panel that never said ready met, #364,
    // then what a SQL import's tables defined twice were, #358, then which step held a slow open, #371,
    // then a look that stopped early and looking for longer, #357), never put before it.
    expect(FEATURES.slice(FEATURES.indexOf('draftDropTimeLimit') + 1)).toEqual([
      'importGuideActionFabricCatalog', 'importGuideCopiedFabricCatalog',
      'importFabricOutcomeClean', 'importFabricOutcomeRepaired', 'importFabricOutcomePartial',
      'importFabricOutcomeFail', 'importFabricOutcomeCancelled', 'importFabricOutcomeTimedOut',
      'majorUpdateNoticeShown', 'majorUpdateNoticeShowMeAround', 'majorUpdateNoticeWhatsNew',
      'layoutFallbackRung2', 'layoutFallbackRung3',
      'dbtSearchFailedWalkFound',
      'activationSlowDbtSearch', 'activationSlowDiscovery', 'activationSlowServices',
      'startLookLateSuggestion', 'dbtSearchSkipped', 'activationSlowWalk',
      'suggestPromptShownAgain',
      'convertToDbmlFromCanvasInfo',
      'dropRouteCanvas', 'dropRouteAfterDrag', 'dropRouteMissedDrop', 'dropRouteDiagramsRow',
      'dropShownUnder1s', 'dropShown1to5s', 'dropShown5to15s', 'dropShownOver15s', 'dropShownNever',
      'dropSlowOpen', 'dropSlowWait', 'dropSlowPrepare', 'dropSlowPlan', 'dropSlowEdit', 'dropSlowSave', 'dropSlowRedraw', 'dropSlowCanvas',
      'readyAfterNoReady', 'readyLate30to60s', 'readyLateOver60s',
      'libraryTablesNone', 'libraryTables1to10', 'libraryTables11to50', 'libraryTables51to199', 'libraryTables200to499', 'libraryTables500Plus',
      'diagramTables51to199', 'diagramTables200to499', 'diagramTables500Plus',
      'domainCreatedExternalGit', 'domainCreatedExternalLocal', 'domainCreatedExternalNoGit',
      'modelChangedExternalGit', 'modelChangedExternalNoGit', 'modelChangedExternalEditor', 'modelChangedExternalDisk',
      'sharedModelFirstOpened', 'modelInGit', 'modelNotInGit', 'modelRepoHasRemote',
      'canvasLoadUnder1s', 'canvasLoad1to5s', 'canvasLoad5to20s', 'canvasLoadCold',
      'canvasPaintUnder1s', 'canvasPaint1to5s', 'canvasPaintOver5s',
      'startLookFromIndex', 'startLookIndexFallback',
      'startLookFoldersUnder200', 'startLookFolders200to2000', 'startLookFoldersOver2000',
      'startLookFoundAfterDeadline', 'dbtSearchFromIndex',
      // #364: what a panel that never said ready met.
      'noReadyHostHeld', 'noReadyClosed30to60s', 'noReadyClosedOver60s',
      // #358: what a SQL import's tables defined twice were.
      'importDuplicateSame', 'importDuplicateDiffers', 'importDuplicateDiffersDefaultSchema', 'importPartialDuplicateOnly',
      // #371: which step held a slow open.
      'canvasLoadSlowManifest', 'canvasLoadSlowYml', 'canvasLoadSlowCatalog', 'canvasLoadSlowRead',
      'canvasLoadSlowPositions', 'canvasLoadSlowPhysical', 'canvasLoadSlowDisplay', 'canvasLoadSlowOther',
      // #357: a look that stopped early, and looking for longer.
      'dbtLookStopped', 'dbtLookLonger', 'dbtLookLongerFound',
      // The host-lag monitor: how often the host was held or starved.
      'hostBusyErd1to5s', 'hostBusyErd5to30s', 'hostBusyErd30to120s', 'hostBusyErdOver120s',
      'hostBusyOther1to5s', 'hostBusyOther5to30s', 'hostBusyOther30to120s', 'hostBusyOtherOver120s',
      'hostStarved',
      // #416: a .dbml table file with no Table in it yet.
      'tableFileNoTable',
      // #420: how a finished day's final fared.
      'heartbeatPostThrew', 'heartbeatPostRefused', 'heartbeatFinalUnconfirmed', 'heartbeatFinalRetried', 'heartbeatFinalDropped',
      // #442: the page the user's Reload made, and the "ERD Studio was updated" page.
      'noReadyReloadReady', 'noReadyReloadClosed', 'canvasUpdatedPage',
      'slowOpenScriptOver10s', 'slowOpenMountOver10s', 'slowOpenOutsidePageOver10s',
      // #449: which project Import from dbt found nothing to draw in.
      'drawNoModelsNoColumns', 'drawNoModelsEmpty', 'drawNoModelsCatalogHasColumns',
      // #450: which kind of work held the host for over 5 s.
      'hostHeldByOpen', 'hostHeldByEdit', 'hostHeldByLibrary', 'hostHeldByDbtYml', 'hostHeldByManifest', 'hostHeldByCatalog',
      'hostHeldBySelectors', 'hostHeldByWatcher', 'hostHeldBySidePanel', 'hostHeldByOther', 'hostHeldUnclear',
      // #463: what the user did with the projectPath warning.
      'projectPathOpenSettings', 'projectPathWarnOff',
      // A change made from the Compare panel was saved.
      'compareApplied',
    ]);
    // #262's per-step load codes follow the logged-error ones and close the 2.0.0 error list;
    // what a failed layout was like (after 2.0.4) is appended after them, then #304's, #319's
    // and which site a logged error came from (#354).
    expect(ERROR_CODES.slice(ERROR_CODES.indexOf('loggedErrorOther') + 1)).toEqual([
      'domainLoadInternalManifest', 'domainLoadInternalYml', 'domainLoadInternalCatalog', 'domainLoadInternalRead',
      'domainLoadInternalPositions', 'domainLoadInternalPhysical', 'domainLoadInternalDisplay', 'domainLoadInternalOther',
      'layoutFailedMemory', 'layoutFailedUnsupported', 'layoutFailedInput', 'layoutFailedEngine', 'layoutFailedResult', 'layoutFailedOther',
      'layoutFailedTablesUnder50', 'layoutFailedTables50to199', 'layoutFailedTables200to499', 'layoutFailedTables500Plus',
      'layoutFailedRelsUnder100', 'layoutFailedRels100to499', 'layoutFailedRels500to1999', 'layoutFailedRels2000Plus',
      'layoutFailedUnder1s', 'layoutFailed1to5s', 'layoutFailedOver5s',
      'layoutFailedAllRungs', 'layoutFailedLastRungTimeout', 'layoutFailedLastRungWorker', 'layoutFailedLastRungMemory',
      'dbtSearchFailedRejected', 'dbtSearchFailedSort', 'dbtSearchFailedThrew',
      'handlerFailedAtRead', 'handlerFailedAtMutate', 'handlerFailedAtLayoutWrite', 'handlerFailedAtStorageWrite',
      'handlerFailedAtJsonWrite', 'handlerFailedAtSave', 'handlerFailedAtOther', 'handlerFailedDbml', 'handlerFailedJson',
      'loggedErrorAtWatcher', 'loggedErrorAtLegacyRename', 'loggedErrorAtRedraw', 'loggedErrorAtExplorerMove',
      'loggedErrorAtFeedbackSend', 'loggedErrorAtFailureAction', 'loggedErrorAtTrackingSession', 'loggedErrorAtTrackingRefresh',
      'loggedErrorUnlistedTag',
      'projectPathInvalidUser', 'projectPathInvalidWorkspace', 'projectPathInvalidRelative', 'projectPathInvalidAbsolute',
      // #417: which model handler threw.
      'handlerFailedModelAdd', 'handlerFailedModelRename', 'handlerFailedModelRemove', 'handlerFailedModelDrop',
      'handlerFailedModelAddExisting', 'handlerFailedModelFromDbt', 'handlerFailedModelMove',
      // #439: which refusal a blocking domainLoadInvalid was.
      'domainLoadInvalidLayer', 'domainLoadInvalidShape', 'domainLoadInvalidVersion',
      // #442: the page the user's Reload made did not say ready either.
      'noReadyAfterReload',
    ]);
    // Liam's decision for B6: no table-count bucket is ever a key of a draft. A canvas open's
    // size is model_count, plus (#331) one fixed range past its 51+; the Table Library's
    // size is one fixed range at activation. Those two families are the only size keys;
    // the other exception is a layout that failed (four fixed ranges, as error codes).
    // #347's startLookFolders* are ranges of folders a walk had listed by a deadline (how far it got), not sizes of the user's model.
    expect(FEATURES.filter((f) => /^draftTables/.test(f))).toEqual([]);
    expect(FEATURES.filter((f) => /Tables\d|Rels\d|TablesUnder|RelsUnder|TablesNone|TablesPlus|\d+Plus$/.test(f))).toEqual([
      'libraryTablesNone', 'libraryTables1to10', 'libraryTables11to50', 'libraryTables51to199', 'libraryTables200to499', 'libraryTables500Plus',
      'diagramTables51to199', 'diagramTables200to499', 'diagramTables500Plus',
    ]);
    expect(ERROR_CODES.filter((c) => /Tables|Rels/.test(c)).every((c) => c.startsWith('layoutFailed'))).toBe(true);
  });

  it('the Worker README lists every 2.0.0 key, one line each, under Keys added in 2.0.0', () => {
    const readme = fs.readFileSync(path.join(__dirname, '../../telemetry/README.md'), 'utf8');
    const at = readme.indexOf('## Keys added in 2.0.0');
    expect(at).toBeGreaterThan(0);
    const next = readme.indexOf('\n## ', at + 1);
    const section = readme.slice(at, next === -1 ? undefined : next);
    // The 2.0.0 list ends at draftDropTimeLimit; a key appended after it is listed under "Keys added after 2.0.0".
    const added = [
      ...FEATURES.slice(FEATURES.indexOf('heartbeatProvisional'), FEATURES.indexOf('draftDropTimeLimit') + 1),
      ...ERROR_CODES.slice(ERROR_CODES.indexOf('activationFailed'), ERROR_CODES.indexOf('domainLoadInternalOther') + 1),
    ];
    for (const key of added) expect(section, key).toMatch(new RegExp(`^- \`${key}\` `, 'm'));
  });

  it('the Worker README lists every key appended after the 2.0.0 list, one line each, under Keys added after 2.0.0, and says how to read Fabric', () => {
    const readme = fs.readFileSync(path.join(__dirname, '../../telemetry/README.md'), 'utf8');
    const at = readme.indexOf('## Keys added after 2.0.0');
    expect(at).toBeGreaterThan(readme.indexOf('## Keys added in 2.0.0'));
    const next = readme.indexOf('\n## ', at + 1);
    const section = readme.slice(at, next === -1 ? undefined : next);
    const added = FEATURES.slice(FEATURES.indexOf('draftDropTimeLimit') + 1);
    expect(added).toEqual([
      'importGuideActionFabricCatalog', 'importGuideCopiedFabricCatalog',
      'importFabricOutcomeClean', 'importFabricOutcomeRepaired', 'importFabricOutcomePartial',
      'importFabricOutcomeFail', 'importFabricOutcomeCancelled', 'importFabricOutcomeTimedOut',
      'majorUpdateNoticeShown', 'majorUpdateNoticeShowMeAround', 'majorUpdateNoticeWhatsNew',
      'layoutFallbackRung2', 'layoutFallbackRung3',
      'dbtSearchFailedWalkFound',
      'activationSlowDbtSearch', 'activationSlowDiscovery', 'activationSlowServices',
      'startLookLateSuggestion', 'dbtSearchSkipped', 'activationSlowWalk',
      'suggestPromptShownAgain',
      'convertToDbmlFromCanvasInfo',
      'dropRouteCanvas', 'dropRouteAfterDrag', 'dropRouteMissedDrop', 'dropRouteDiagramsRow',
      'dropShownUnder1s', 'dropShown1to5s', 'dropShown5to15s', 'dropShownOver15s', 'dropShownNever',
      'dropSlowOpen', 'dropSlowWait', 'dropSlowPrepare', 'dropSlowPlan', 'dropSlowEdit', 'dropSlowSave', 'dropSlowRedraw', 'dropSlowCanvas',
      'readyAfterNoReady', 'readyLate30to60s', 'readyLateOver60s',
      'libraryTablesNone', 'libraryTables1to10', 'libraryTables11to50', 'libraryTables51to199', 'libraryTables200to499', 'libraryTables500Plus',
      'diagramTables51to199', 'diagramTables200to499', 'diagramTables500Plus',
      'domainCreatedExternalGit', 'domainCreatedExternalLocal', 'domainCreatedExternalNoGit',
      'modelChangedExternalGit', 'modelChangedExternalNoGit', 'modelChangedExternalEditor', 'modelChangedExternalDisk',
      'sharedModelFirstOpened', 'modelInGit', 'modelNotInGit', 'modelRepoHasRemote',
      'canvasLoadUnder1s', 'canvasLoad1to5s', 'canvasLoad5to20s', 'canvasLoadCold',
      'canvasPaintUnder1s', 'canvasPaint1to5s', 'canvasPaintOver5s',
      'startLookFromIndex', 'startLookIndexFallback',
      'startLookFoldersUnder200', 'startLookFolders200to2000', 'startLookFoldersOver2000',
      'startLookFoundAfterDeadline', 'dbtSearchFromIndex',
      // #364: what a panel that never said ready met.
      'noReadyHostHeld', 'noReadyClosed30to60s', 'noReadyClosedOver60s',
      // #358: what a SQL import's tables defined twice were.
      'importDuplicateSame', 'importDuplicateDiffers', 'importDuplicateDiffersDefaultSchema', 'importPartialDuplicateOnly',
      // #371: which step held a slow open.
      'canvasLoadSlowManifest', 'canvasLoadSlowYml', 'canvasLoadSlowCatalog', 'canvasLoadSlowRead',
      'canvasLoadSlowPositions', 'canvasLoadSlowPhysical', 'canvasLoadSlowDisplay', 'canvasLoadSlowOther',
      // #357: a look that stopped early, and looking for longer.
      'dbtLookStopped', 'dbtLookLonger', 'dbtLookLongerFound',
      // The host-lag monitor: how often the host was held or starved.
      'hostBusyErd1to5s', 'hostBusyErd5to30s', 'hostBusyErd30to120s', 'hostBusyErdOver120s',
      'hostBusyOther1to5s', 'hostBusyOther5to30s', 'hostBusyOther30to120s', 'hostBusyOtherOver120s',
      'hostStarved',
      // #416: a .dbml table file with no Table in it yet.
      'tableFileNoTable',
      // #420: how a finished day's final fared.
      'heartbeatPostThrew', 'heartbeatPostRefused', 'heartbeatFinalUnconfirmed', 'heartbeatFinalRetried', 'heartbeatFinalDropped',
      // #442: the page the user's Reload made, and the "ERD Studio was updated" page.
      'noReadyReloadReady', 'noReadyReloadClosed', 'canvasUpdatedPage',
      'slowOpenScriptOver10s', 'slowOpenMountOver10s', 'slowOpenOutsidePageOver10s',
      // #449: which project Import from dbt found nothing to draw in.
      'drawNoModelsNoColumns', 'drawNoModelsEmpty', 'drawNoModelsCatalogHasColumns',
      // #450: which kind of work held the host for over 5 s.
      'hostHeldByOpen', 'hostHeldByEdit', 'hostHeldByLibrary', 'hostHeldByDbtYml', 'hostHeldByManifest', 'hostHeldByCatalog',
      'hostHeldBySelectors', 'hostHeldByWatcher', 'hostHeldBySidePanel', 'hostHeldByOther', 'hostHeldUnclear',
      // #463: what the user did with the projectPath warning.
      'projectPathOpenSettings', 'projectPathWarnOff',
      // A change made from the Compare panel was saved.
      'compareApplied',
    ]);
    for (const key of added) expect(section, key).toMatch(new RegExp(`^- \`${key}\` `, 'm'));
    // The error codes appended after the 2.0.0 list (a failed layout's class, size, duration and fallbacks;
    // then why the host's dbt search failed, #304; then where a canvas handler failure came from, #319;
    // then which site a logged error came from, #354; then the scope and form of a projectPath that is
    // not a folder, #370; then which model handler threw, #417; then which refusal a blocking
    // domainLoadInvalid was, #439; then the page a Reload made that stayed blank too, #442), marked as errors.
    const addedErrors = ERROR_CODES.slice(ERROR_CODES.indexOf('domainLoadInternalOther') + 1);
    expect(addedErrors).toHaveLength(57);
    for (const code of addedErrors) expect(section, code).toMatch(new RegExp(`^- \`${code}\` \\(error\\) `, 'm'));
    // Import outcomes: a failure inside ERD Studio is an outcome key; one inside Fabric is a copy with no outcome.
    const outcomes = readme.slice(readme.indexOf('### Import outcomes (2.0)'), readme.indexOf('### Onboarding funnel'));
    expect(outcomes).toContain('importFabricOutcomeFail');
    expect(outcomes).toContain('importGuideCopiedFabricCatalog');
  });

  it('every dbt parse failure category and placeholder adapter has its feature key', () => {
    for (const key of Object.values(DBT_PARSE_FAILURE_FEATURES)) expect(FEATURES, key).toContain(key);
    expect(new Set(Object.values(DBT_PARSE_FAILURE_FEATURES)).size).toBe(Object.keys(DBT_PARSE_FAILURE_FEATURES).length);
    const adapterKeys = FEATURES.filter((f) => f.startsWith('dbtNoCreds'));
    expect(adapterKeys).toEqual(THROWAWAY_ADAPTERS.map((a) => NO_CREDS_ADAPTER_FEATURES[a]));
  });

  it('the Worker README documents the Run dbt parse keys in a Run dbt parse funnel row', () => {
    const readme = fs.readFileSync(path.join(__dirname, '../../telemetry/README.md'), 'utf8');
    expect(readme).toMatch(/^\| Run dbt parse \|/m);
    for (const key of FEATURES.slice(FEATURES.indexOf('dbtParseLaunched'))) expect(readme, key).toContain(`\`${key}\``);
    for (const code of ['dbtProfileWriteFailed', 'dbtRunFailed', 'manifestRetryFailed']) expect(readme, code).toContain(`\`${code}\``);
  });

  it('the Worker README documents the onboarding guide keys in a Guide funnel row', () => {
    const readme = fs.readFileSync(path.join(__dirname, '../../telemetry/README.md'), 'utf8');
    expect(readme).toMatch(/^\| Guide \|/m);
    for (const key of FEATURES.slice(FEATURES.indexOf('guideStarted'))) expect(readme, key).toContain(`\`${key}\``);
  });

  it('telemetry.json documents every feature key', () => {
    const doc = fs.readFileSync(path.join(__dirname, '../../telemetry.json'), 'utf8');
    for (const f of FEATURES) expect(doc).toContain(f);
  });

  it('telemetry.json documents every error key', () => {
    const doc = fs.readFileSync(path.join(__dirname, '../../telemetry.json'), 'utf8');
    for (const e of ERROR_CODES) expect(doc).toContain(e);
  });

  it('telemetry.json lists exactly the physical tool and platform values', () => {
    const fields = JSON.parse(fs.readFileSync(path.join(__dirname, '../../telemetry.json'), 'utf8')).events['liamwynne.erd-studio/heartbeat'];
    const listed = (field: string): string[] =>
      (/\[([^\]]*)\]/.exec(fields[field].comment)?.[1] ?? '').split(',').map((v: string) => v.trim());
    expect(listed('physicalTools')).toEqual([...PHYSICAL_TOOLS]);
    expect(listed('platforms')).toEqual([...PLATFORMS]);
  });
});

describe('model file failure sub-codes (#110)', () => {
  it('maps every TableFileErrorKind to its own listed error code', () => {
    const kinds = ['read', 'yamlIndent', 'yamlScalar', 'yamlStructure', 'yamlDuplicateKey', 'yamlOther'] as const;
    const codes = kinds.map(tableFileErrorCode);
    expect(codes).toEqual([
      'modelFileRead',
      'modelFileYamlIndent',
      'modelFileYamlScalar',
      'modelFileYamlStructure',
      'modelFileYamlDuplicateKey',
      'modelFileYamlOther',
    ]);
    for (const code of codes) expect(ERROR_CODES).toContain(code);
  });

  it('appends the sub-codes after `other`, so no existing index moves', () => {
    const other = ERROR_CODES.indexOf('other');
    expect(ERROR_CODES.slice(other + 1, other + 7)).toEqual([
      'modelFileRead',
      'modelFileYamlIndent',
      'modelFileYamlScalar',
      'modelFileYamlStructure',
      'modelFileYamlDuplicateKey',
      'modelFileYamlOther',
    ]);
  });

  it('counts the sub-code alongside the modelFileParse total', () => {
    let s = emptyCounters('2026-09-24');
    for (const kind of ['yamlScalar', 'yamlScalar', 'yamlIndent'] as const) {
      s = recordError(s, 'modelFileParse');
      s = recordError(s, tableFileErrorCode(kind));
    }
    expect(buildHeartbeat(s, ENV).errors).toEqual({ modelFileParse: 3, modelFileYamlScalar: 2, modelFileYamlIndent: 1 });
  });
});

describe('recordFeatureOnce', () => {
  it('counts a presence flag at most once per day', () => {
    let s = emptyCounters('2026-09-24');
    s = repeat(s, 5, x => recordFeatureOnce(x, 'harnessPresent'));
    expect(s.features.harnessPresent).toBe(1);
    expect(nextDay(s, '2026-09-25').features.harnessPresent).toBeUndefined();
  });

  it('returns the same state when already counted', () => {
    const s = recordFeatureOnce(emptyCounters('2026-09-24'), 'harnessPresent');
    expect(recordFeatureOnce(s, 'harnessPresent')).toBe(s);
  });
});

describe('environment, assistants and retention (1.6.3)', () => {
  it('maps editor app names to a fixed host id', () => {
    expect(hostBucket('Visual Studio Code')).toBe('vscode');
    expect(hostBucket('Visual Studio Code - Insiders')).toBe('vscodeInsiders');
    expect(hostBucket('Cursor')).toBe('cursor');
    expect(hostBucket('Windsurf')).toBe('windsurf');
    expect(hostBucket('Windsurf - Next')).toBe('windsurf');
    expect(hostBucket('VSCodium')).toBe('vscodium');
    expect(hostBucket('Trae')).toBe('trae');
    expect(hostBucket('Kiro')).toBe('kiro');
    expect(hostBucket('Positron')).toBe('positron');
    expect(hostBucket('Antigravity')).toBe('antigravity');
    expect(hostBucket('Jane\'s Private Editor')).toBe('other');
    expect(hostBucket('')).toBe('other');
  });

  it('maps remote names to a fixed remote kind', () => {
    expect(remoteBucket(undefined, false)).toBe('local');
    expect(remoteBucket(undefined, true)).toBe('web');
    expect(remoteBucket('ssh-remote', false)).toBe('ssh');
    expect(remoteBucket('wsl', false)).toBe('wsl');
    expect(remoteBucket('dev-container', false)).toBe('container');
    expect(remoteBucket('attached-container', false)).toBe('container');
    expect(remoteBucket('codespaces', true)).toBe('codespaces');
    expect(remoteBucket('tunnel', false)).toBe('other');
  });

  it('buckets recent-day counts', () => {
    expect([0, 1, 2, 3, 4, 7, 8, 14, 15, 28].map(recentDaysBucket))
      .toEqual(['0', '1', '2-3', '2-3', '4-7', '4-7', '8-14', '8-14', '15-28', '15-28']);
  });

  it('remembers only the window of days, sorted and without duplicates', () => {
    let days: string[] = [];
    for (const d of ['2026-09-01', '2026-09-20', '2026-09-20', '2026-09-10']) days = rememberDay(days, d);
    expect(days).toEqual(['2026-09-01', '2026-09-10', '2026-09-20']);
    // 2026-10-15 is 44 days after 09-01 and 25 after 09-20.
    expect(rememberDay(days, '2026-10-15')).toEqual(['2026-09-20', '2026-10-15']);
    expect(rememberDay(['not a day', '2026-10-15'], '2026-10-15')).toEqual(['2026-10-15']);
    expect(RETENTION_WINDOW_DAYS).toBe(28);
  });

  it('counts days in the 28 days ending on the reported day', () => {
    const days = ['2026-08-27', '2026-08-28', '2026-09-24', '2026-09-25'];
    // 08-28 is 27 days before 09-24 (inside), 08-27 is 28 (outside), 09-25 is after.
    expect(recentDaysCount(days, '2026-09-24')).toBe(2);
    expect(recentDaysCount(undefined, '2026-09-24')).toBe(0);
  });

  it('buckets the days to the first canvas, or never', () => {
    expect(firstCanvasBucket('2026-09-01', null, '2026-09-24')).toBe('never');
    expect(firstCanvasBucket('2026-09-01', '2026-09-01', '2026-09-24')).toBe('0');
    expect(firstCanvasBucket('2026-09-01', '2026-09-05', '2026-09-24')).toBe('1-7');
    // A first canvas after the reported day had not happened yet on that day.
    expect(firstCanvasBucket('2026-09-01', '2026-09-25', '2026-09-24')).toBe('never');
  });

  it('keeps the dev flag once set for the day, and carries env, assistants and harnesses over', () => {
    const env = { extVersion: '1.6.3', vscodeVersion: '1.105.0', host: 'vscode' as const, remote: 'local' as const };
    let s = stampEnv(emptyCounters('2026-09-24'), { ...env, dev: true });
    s = stampEnv(s, { ...env, dev: false });
    expect(s.env?.dev).toBe(true);
    s = recordHarnesses(recordAssistants(s, ['copilot']), ['copilot']);
    const next = nextDay(s, '2026-09-25');
    expect(next.env).toEqual(s.env);
    expect(next.assistants).toEqual(['copilot']);
    expect(next.harnesses).toEqual(['copilot']);
  });

  it('unions assistants and harnesses in a fixed order and returns stamped state unchanged', () => {
    let s = recordAssistants(emptyCounters('2026-09-24'), ['cursor']);
    s = recordAssistants(s, ['claude', 'cursor']);
    expect(s.assistants).toEqual(['claude', 'cursor']);
    const env = { extVersion: '1.6.3', vscodeVersion: '1.105.0', host: 'vscode' as const, remote: 'local' as const, dev: false };
    const stamped = stampEnv(s, env);
    expect(stampEnv(stamped, env)).toBe(stamped);
  });

  it('buckets layout durations into feature keys', () => {
    expect(layoutFeature(120, true)).toBe('layoutUnder1s');
    expect(layoutFeature(1000, true)).toBe('layout1to5s');
    expect(layoutFeature(5000, true)).toBe('layout1to5s');
    expect(layoutFeature(5001, true)).toBe('layoutOver5s');
    expect(layoutFeature(10, false)).toBe('layoutFailed');
  });
});

describe('physical tooling', () => {
  const day = (): DailyCounters => recordActivation(emptyCounters('2026-09-24'), {
    outcome: 'project_found', hasSemanticDir: true, domainCount: 1,
  });

  it('is left out of the body until a detection has run that day', () => {
    const body = buildHeartbeat(day(), ENV);
    expect('physicalTools' in body).toBe(false);
    expect('platforms' in body).toBe(false);
  });

  it('sends empty lists when a detection ran and found nothing', () => {
    const body = buildHeartbeat(recordPhysicalTooling(day(), { tools: [], platforms: [] }), ENV);
    expect(body.physicalTools).toEqual([]);
    expect(body.platforms).toEqual([]);
  });

  it('unions the workspaces looked at that day, in allowlist order', () => {
    let s = recordPhysicalTooling(day(), { tools: ['notebooks', 'dbt'], platforms: ['snowflake'] });
    s = recordPhysicalTooling(s, { tools: ['fabric', 'dbt'], platforms: ['fabric', 'databricks'] });
    const body = buildHeartbeat(s, ENV);
    expect(body.physicalTools).toEqual(['dbt', 'fabric', 'notebooks']);
    expect(body.platforms).toEqual(['databricks', 'snowflake', 'fabric']);
  });

  it('does not carry over to the next day: it describes workspaces, not the machine', () => {
    const s = recordPhysicalTooling(day(), { tools: ['dbt'], platforms: ['postgres'] });
    const next = nextDay(s, '2026-09-25');
    expect(next.physicalTools).toBeUndefined();
    expect(next.platforms).toBeUndefined();
  });
});
