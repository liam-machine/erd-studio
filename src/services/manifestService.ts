/**
 * ManifestService — parses dbt's target/manifest.json to extract model
 * and column metadata. Uses JSON.parse in a worker thread for non-blocking
 * parsing of large manifests (~14x faster than stream-json for 60MB files).
 *
 * Only the "nodes" section is extracted; macros, sources, exposures, and
 * metrics are skipped to minimise memory usage.
 */

import * as fs from 'fs';
import * as path from 'path';
import { Worker } from 'worker_threads';

import type {
  ManifestColumn,
  ManifestData,
  ManifestModelInfo,
  ManifestRelationshipTest,
  ManifestWorkerError,
  ManifestWorkerResult,
} from '../types/manifest';
import {
  defaultDbtProjectConfig,
  resolveManifestPath,
  type DbtProjectConfig,
} from './dbtProjectConfig';
import { normaliseName } from './nameUtils';
import { extractManifestData } from '../workers/manifestExtractor';
import { createLogger, log } from './logger';
import { timedSync } from './trace';

/** Timings of reading the dbt project's files. */
const dbtLog = createLogger('dbt');

/** Default upper bound for a single worker parse before it is abandoned. */
export const DEFAULT_PARSE_TIMEOUT_MS = 120_000;

/**
 * Thrown by the parser when `manifest.json` does not exist at all. Unlike a
 * malformed or truncated file (which is transient — dbt is mid-write), a
 * missing file is definitive: `dbt clean` ran, or dbt was never compiled.
 */
export class ManifestMissingError extends Error {
  constructor(public readonly manifestPath: string) {
    super(`manifest.json not found at ${manifestPath}. Run "dbt parse" to generate it.`);
    this.name = 'ManifestMissingError';
  }
}

/** A worker parse ran past {@link ManifestServiceOptions.parseTimeoutMs} and was abandoned. */
/** Why a manifest load served stale data: see {@link ManifestService.staleReason}. */
export type ManifestStaleReason = 'midWrite' | 'malformed' | 'timeout';

export class ManifestParseTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Manifest parse timed out after ${timeoutMs}ms`);
    this.name = 'ManifestParseTimeoutError';
  }
}

/** Why a fresh (uncached) manifest load failed. */
export type ManifestLoadFailure = 'missing' | 'malformed' | 'timeout';

export interface ManifestServiceOptions {
  /** dbt project paths (target-path, model-paths). Defaults to dbt's own defaults. */
  dbtConfig?: Partial<DbtProjectConfig>;
  /** Abort a worker parse that runs longer than this. */
  parseTimeoutMs?: number;
  /**
   * Parse on the calling thread with the same pure extractor the worker runs,
   * instead of spawning `dist/manifestWorker.js`. For one-shot callers (the
   * `erd-studio` CLI) that gain nothing from a worker and must stay a single
   * self-contained file. The extension host always uses the worker.
   */
  parseInProcess?: boolean;
  /**
   * Told once per failed parse (never for a cached answer). The extension
   * host counts these for usage telemetry; other callers leave it unset.
   */
  onLoadFailure?: (failure: ManifestLoadFailure) => void;
  /**
   * False when the open root has no `dbt_project.yml` (logical-only mode):
   * every load answers an empty, non-missing manifest without touching the
   * disk, and `onLoadFailure` is never told — there is no manifest to miss.
   * Defaults to true.
   */
  enabled?: boolean;
}

/** Reconstruct Maps and Sets from the worker's plain-object result. */
function deserializeWorkerResult(raw: ManifestWorkerResult): ManifestData {
  const models = new Map(Object.entries(raw.models));

  const uniqueColumns = new Map<string, Set<string>>();
  for (const [model, cols] of Object.entries(raw.uniqueColumns)) {
    uniqueColumns.set(model, new Set(cols));
  }

  const compositeUniqueGroups = new Map(Object.entries(raw.compositeUniqueGroups));

  return {
    models,
    relationshipTests: raw.relationshipTests,
    uniqueColumns,
    compositeUniqueGroups,
    // Normalised here so callers can test membership with the same key they
    // use for every other manifest lookup.
    disabledModels: new Set(raw.disabledModels.map(normaliseName)),
    resourceDocs: new Map(
      Object.values(raw.resourceDocs ?? {}).map((info) => [normaliseName(info.name), info]),
    ),
    ...(raw.compositeForeignKeys ? { compositeForeignKeys: raw.compositeForeignKeys } : {}),
    ...(raw.placeholderProfile === true ? { placeholderProfile: true } : {}),
    ...(raw.notNullColumns
      ? { notNullColumns: new Map(Object.entries(raw.notNullColumns).map(([model, cols]) => [model, new Set(cols)])) }
      : {}),
    ...(raw.sourceRelationshipTests ? { sourceRelationshipTests: raw.sourceRelationshipTests } : {}),
    ...(raw.sources ? { sources: raw.sources } : {}),
  };
}

export class ManifestService {
  private cache: ManifestData | null = null;
  private loadPromise: Promise<ManifestData> | null = null;
  private loadId = 0;

  /** Worker for the in-flight parse, so invalidate() can cancel it. */
  private activeWorker: Worker | null = null;

  private readonly dbtConfig: DbtProjectConfig;
  private readonly parseTimeoutMs: number;
  private readonly parseInProcess: boolean;
  private readonly onLoadFailure?: (failure: ManifestLoadFailure) => void;
  private readonly enabled: boolean;

  constructor(options: ManifestServiceOptions = {}) {
    const defaults = defaultDbtProjectConfig();
    this.dbtConfig = {
      // Seed / snapshot paths come straight from the defaults: this service
      // only ever resolves target-path, but the config type is shared.
      ...defaults,
      targetPath: options.dbtConfig?.targetPath ?? defaults.targetPath,
      modelPaths: options.dbtConfig?.modelPaths?.length ? options.dbtConfig.modelPaths : defaults.modelPaths,
    };
    this.parseTimeoutMs = options.parseTimeoutMs ?? DEFAULT_PARSE_TIMEOUT_MS;
    this.parseInProcess = options.parseInProcess === true;
    this.onLoadFailure = options.onLoadFailure;
    this.enabled = options.enabled !== false;
  }

  /**
   * Last successfully parsed manifest data. Survives invalidate() so it can
   * serve as a fallback when a parse fails (e.g. manifest mid-write by dbt).
   */
  private lastKnownGood: ManifestData | null = null;

  /**
   * True when the most recent loadManifest() returned stale/fallback data
   * because the parse failed. Callers can check this to schedule a retry.
   */
  private _isStale = false;
  get isStale(): boolean {
    return this._isStale;
  }

  /**
   * Why the most recent loadManifest() was stale (#263), or null when it was
   * not: `midWrite` — it parsed but listed no models where the last good one
   * had some (dbt part-way through writing it); `malformed` — it is not valid
   * JSON; `timeout` — it took longer to read than ERD Studio allows.
   */
  private _staleReason: ManifestStaleReason | null = null;
  get staleReason(): ManifestStaleReason | null {
    return this._staleReason;
  }

  /** Whether an earlier good manifest is being shown in place of an unreadable one (#263). */
  get hasLastKnownGood(): boolean {
    return this.lastKnownGood !== null;
  }

  /**
   * True when the most recent loadManifest() found no manifest.json on disk.
   * Distinct from isStale: a missing file is definitive (not mid-write), so
   * no fallback data is served and no retry is scheduled.
   */
  private _isMissing = false;
  get isMissing(): boolean {
    return this._isMissing;
  }

  /**
   * Whether the last good load was written by Parse without your
   * credentials (its schemas are placeholders, blanked on load).
   */
  get placeholderProfile(): boolean {
    return this.lastKnownGood?.placeholderProfile === true;
  }

  /** Absolute path of the manifest this service reads for `projectPath`. */
  getManifestPath(projectPath: string): string {
    return resolveManifestPath(projectPath, this.dbtConfig);
  }

  /**
   * Parse the manifest and cache model data.
   * Returns cached data on subsequent calls until invalidate() is called.
   *
   * If the manifest file does not exist, returns an empty ManifestData
   * (graceful degradation — user may not have run `dbt compile` yet).
   */
  async loadManifest(projectPath: string): Promise<ManifestData> {
    if (this.cache) {
      return this.cache;
    }

    // Logical-only (no dbt_project.yml): nothing to read and nothing missing.
    if (!this.enabled) {
      this.cache = this.emptyManifest();
      return this.cache;
    }

    // Deduplicate concurrent calls — if a parse is already in progress, wait for it
    if (this.loadPromise) {
      return this.loadPromise;
    }

    const currentLoadId = ++this.loadId;
    this.loadPromise = this.parseManifest(projectPath);
    try {
      const result = await this.loadPromise;
      // Only cache if we haven't been invalidated during the parse
      if (currentLoadId === this.loadId) {
        // Semantic regression: parse succeeded but returned 0 models when
        // we previously had data. This happens when dbt partially flushes
        // a valid-but-incomplete JSON file (e.g. `{"metadata":{},"nodes":{}}`).
        // Treat it like a parse failure — serve stale data and trigger retry.
        if (
          result.models.size === 0 &&
          this.lastKnownGood &&
          this.lastKnownGood.models.size > 0
        ) {
          log.warn(
            '[ManifestService] Parse returned 0 models (previously had data). ' +
            'File likely mid-write. Returning last known good data.',
          );
          this.cache = this.lastKnownGood;
          this._isStale = true;
          this._staleReason = 'midWrite';
          return this.lastKnownGood;
        }

        this.cache = result;
        this.lastKnownGood = result;
        this._isStale = false;
        this._staleReason = null;
        this._isMissing = false;
      }
      return result;
    } catch (err) {
      if (err instanceof ManifestMissingError) {
        // Definitive: the file is gone (dbt clean / never compiled). Serving
        // last-known-good here would show models from a manifest that no
        // longer exists, so drop it and report empty, non-stale data.
        log.warn(`[ManifestService] ${err.message}`);
        const empty = this.emptyManifest();
        if (currentLoadId === this.loadId) {
          this.onLoadFailure?.('missing');
          this.lastKnownGood = null;
          this.cache = empty;
          this._isStale = false;
          this._staleReason = null;
          this._isMissing = true;
        }
        return empty;
      }

      // Parse failed — likely manifest is mid-write by dbt.
      // Return stale data (or empty) so the graph stays visible.
      const message = err instanceof Error ? err.message : String(err);
      log.warn(
        `[ManifestService] Parse failed (file may be mid-write): ${message}. ` +
        'Returning last known good data.',
      );
      const fallback = this.lastKnownGood ?? this.emptyManifest();
      if (currentLoadId === this.loadId) {
        const reason = err instanceof ManifestParseTimeoutError ? 'timeout' : 'malformed';
        this.onLoadFailure?.(reason);
        this.cache = fallback;
        this._isStale = true;
        this._staleReason = reason;
      }
      return fallback;
    } finally {
      if (currentLoadId === this.loadId) {
        this.loadPromise = null;
      }
    }
  }

  /** The manifest as last loaded (the last good one when a later parse failed), without loading; undefined when none was. */
  peekManifest(): ManifestData | undefined {
    return this.cache ?? this.lastKnownGood ?? undefined;
  }

  /** Get columns for a specific model by short name (e.g. "dim_customer"). */
  getModelColumns(modelName: string): ManifestColumn[] {
    const model = this.cache?.models.get(modelName);
    return model?.columns ?? [];
  }

  /** Check if a model exists in the manifest by short name. */
  hasModel(modelName: string): boolean {
    return this.cache?.models.has(modelName) ?? false;
  }

  /** Get all short model names from the manifest. */
  getModelNames(): string[] {
    if (!this.cache) {
      return [];
    }
    return Array.from(this.cache.models.keys());
  }

  /** Get full model info by short name. */
  getModel(modelName: string): ManifestModelInfo | undefined {
    return this.cache?.models.get(modelName);
  }

  /** Get all relationship tests from the manifest. */
  getRelationshipTests(): ManifestRelationshipTest[] {
    return this.cache?.relationshipTests ?? [];
  }

  /** Clear the cache so the next loadManifest call re-parses from disk. */
  invalidate(): void {
    this.loadId++;
    this.cache = null;
    this.loadPromise = null;
    this._isStale = false;
    this._staleReason = null;
    this._isMissing = false;
    // Cancel any in-flight parse — its result would be discarded by the
    // loadId guard anyway, so don't let it keep chewing through a 60MB file.
    if (this.activeWorker) {
      void this.activeWorker.terminate();
      this.activeWorker = null;
    }
  }

  /**
   * Get unique top-level model folders from the manifest.
   * Extracts the first two path segments (e.g., "models/silver") from each model's
   * originalFilePath. Only includes paths inside a configured model path
   * (dbt_project.yml `model-paths`, default "models/").
   *
   * @returns Sorted array of folder paths (e.g., ["models/gold", "models/silver"])
   */
  getModelFolders(): string[] {
    if (!this.cache) {
      return [];
    }

    const folders = new Set<string>();
    for (const model of this.cache.models.values()) {
      const filePath = model.originalFilePath?.replace(/\\/g, '/');
      if (!filePath) {
        continue;
      }
      const modelPath = this.dbtConfig.modelPaths.find((mp) => filePath.startsWith(mp + '/'));
      if (!modelPath) {
        continue;
      }

      const rest = filePath.slice(modelPath.length + 1).split('/');
      if (rest.length >= 2) {
        folders.add(`${modelPath}/${rest[0]}`);
      }
    }

    return Array.from(folders).sort();
  }

  /**
   * Parse manifest.json in a worker thread using JSON.parse.
   * File existence and 0-byte checks run on the main thread for fast rejection.
   */
  private parseManifest(projectPath: string): Promise<ManifestData> {
    const manifestPath = this.getManifestPath(projectPath);

    if (!fs.existsSync(manifestPath)) {
      return Promise.reject(new ManifestMissingError(manifestPath));
    }

    // Guard: file exists but is 0 bytes — dbt truncates the file before
    // writing new content (Python open("w")), so the watcher can fire
    // in between truncation and write. Rejecting here triggers the
    // stale-while-revalidate fallback in loadManifest().
    const stat = fs.statSync(manifestPath);
    if (stat.size === 0) {
      return Promise.reject(new Error('Manifest file is empty (likely mid-write by dbt)'));
    }

    if (this.parseInProcess) {
      return this.parseManifestInProcess(manifestPath);
    }

    return new Promise<ManifestData>((resolve, reject) => {
      // In production (bundled by esbuild), both extension.js and manifestWorker.js
      // live in dist/. When running tests (vitest, unbundled), __dirname is src/services/
      // so we resolve from the project root's dist/ directory instead.
      const isUnbundled = __dirname.endsWith(path.join('src', 'services'));
      const workerPath = isUnbundled
        ? path.resolve(__dirname, '..', '..', 'dist', 'manifestWorker.js')
        : path.join(__dirname, 'manifestWorker.js');
      const worker = new Worker(workerPath);
      this.activeWorker = worker;
      let timedOut = false;

      const settle = () => {
        clearTimeout(timer);
        if (this.activeWorker === worker) {
          this.activeWorker = null;
        }
      };

      const timer = setTimeout(() => {
        timedOut = true;
        settle();
        void worker.terminate();
        reject(new ManifestParseTimeoutError(this.parseTimeoutMs));
      }, this.parseTimeoutMs);

      worker.once('message', (msg: ManifestWorkerResult | ManifestWorkerError) => {
        settle();
        void worker.terminate();
        if ('error' in msg) {
          log.error(`[ManifestService] Failed to parse manifest: ${(msg as ManifestWorkerError).error}`);
          reject(new Error(`Failed to parse manifest.json: ${(msg as ManifestWorkerError).error}`));
          return;
        }
        // The worker parsed the file; turning its answer into maps runs on the extension host.
        try {
          resolve(timedSync(
            dbtLog,
            'manifest',
            `Took the worker's reading of ${manifestPath}`,
            () => deserializeWorkerResult(msg as ManifestWorkerResult),
            (data) => `${data.models.size} model(s)`,
          ));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      worker.once('error', (err) => {
        settle();
        void worker.terminate();
        reject(new Error(`Manifest worker crashed: ${err.message}`));
      });

      worker.once('exit', (code) => {
        // Fires if the worker exits without posting a message (e.g. OOM kill,
        // or terminated by invalidate()/timeout). If resolve/reject was
        // already called, this is a no-op.
        const cancelled = this.activeWorker !== worker;
        settle();
        if (timedOut) {
          return;
        }
        reject(new Error(
          cancelled
            ? 'Manifest parse cancelled by invalidate()'
            : `Manifest worker exited unexpectedly with code ${code}`,
        ));
      });

      worker.postMessage(manifestPath);
    });
  }

  /**
   * The worker's job, done on this thread: the same read, `JSON.parse` and
   * `extractManifestData`, and the same round trip through
   * `deserializeWorkerResult` so the result is identical to the worker path.
   * Errors are worded as the worker's are, so `loadManifest` treats them alike.
   */
  private async parseManifestInProcess(manifestPath: string): Promise<ManifestData> {
    // All of it on the extension host: timed, so the host-lag monitor names it.
    return timedSync(dbtLog, 'manifest', `Parsed ${manifestPath} in the extension host (no worker thread)`, () => {
      let result: ManifestWorkerResult;
      try {
        const raw = fs.readFileSync(manifestPath, 'utf-8');
        result = extractManifestData(JSON.parse(raw) as Record<string, unknown>);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        log.error(`[ManifestService] Failed to parse manifest: ${message}`);
        throw new Error(`Failed to parse manifest.json: ${message}`);
      }
      return deserializeWorkerResult(result);
    }, (data) => `${data.models.size} model(s)`);
  }

  private emptyManifest(): ManifestData {
    return {
      models: new Map(),
      relationshipTests: [],
      uniqueColumns: new Map(),
      compositeUniqueGroups: new Map(),
      disabledModels: new Set(),
      resourceDocs: new Map(),
    };
  }
}
